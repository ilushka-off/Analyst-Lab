from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import logging
import threading
import time

from fastapi import FastAPI, Request
from starlette.responses import Response
from starlette.concurrency import run_in_threadpool

from .core.config import Settings
from .db.session import DatabasePool
from .storages.catalog import initialize_catalog
from .core.http import APIError, PRIVATE_HEADERS, reply, verified_client_ip, authentication_headers

logger = logging.getLogger("analyst.api")


class RequestBoundary:
    """Bound input and preserve canonical origin / proxy trust before routers."""

    def __init__(self, app, settings, telemetry=None):
        self.app, self.settings, self.telemetry = app, settings, telemetry

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = {key.decode("latin1"): value.decode("latin1") for key,value in scope["headers"]}
        state = scope.setdefault("state", {})
        state["cancelled"] = threading.Event()
        state["db_handles"] = []
        state["deadline"] = time.monotonic() + self.settings.request_timeout_seconds
        started = False
        async def guarded_send(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                response_headers = [(k,v) for k,v in message.get("headers",[]) if k.lower() not in {b"cache-control",b"etag",b"last-modified"}]
                response_headers.append((b"cache-control",b"private, no-store"))
                response_headers = authentication_headers(message["status"], response_headers)
                message = {**message,"headers":response_headers}
            await send(message)
        try:
            peer = (scope.get("client") or ("unknown",0))[0]
            state["client_ip"] = verified_client_ip(peer, headers.get("x-forwarded-for"), self.settings.trust_proxy)
            hop = set(part.strip().lower() for part in headers.get("connection","").split(","))
            if hop & {"origin","cookie","authorization","sec-fetch-site"}:
                raise APIError(400,"Некорректные заголовки запроса.")
            limit = 16384 if scope['path']=='/api/telemetry/traces' else 1050000 if scope["path"].startswith("/api/live/rooms") else 650000
            declared = headers.get("content-length")
            if declared is not None and (not declared.isascii() or not declared.isdigit() or int(declared)>limit):
                raise APIError(413,"Слишком большой запрос.")
            chunks, size = [],0
            body_deadline=time.monotonic()+self.settings.body_timeout_seconds
            while True:
                remaining=body_deadline-time.monotonic()
                if remaining<=0:
                    raise APIError(408,"Истекло время получения запроса.")
                try:
                    message=await asyncio.wait_for(receive(),timeout=remaining)
                except asyncio.TimeoutError:
                    raise APIError(408,"Истекло время получения запроса.") from None
                if message["type"]=="http.disconnect":
                    state["cancelled"].set()
                    return
                if message["type"]!="http.request":
                    continue
                chunk=message.get("body",b"")
                size+=len(chunk)
                if size>limit:
                    raise APIError(413,"Слишком большой запрос.")
                chunks.append(chunk)
                if not message.get("more_body",False):
                    break
            state["raw_body"]=b"".join(chunks)
            delivered=False
            async def cached_receive():
                nonlocal delivered
                if not delivered:
                    delivered=True
                    return {"type":"http.request","body":state["raw_body"],"more_body":False}
                return await receive()
            try:
                remaining=state["deadline"]-time.monotonic()
                if remaining<=0:
                    raise asyncio.TimeoutError()
                await asyncio.wait_for(self.app(scope,cached_receive,guarded_send),timeout=remaining)
            except asyncio.TimeoutError:
                state["cancelled"].set()
                for connection in list(state["db_handles"]):
                    try:
                        await run_in_threadpool(connection.cancel)
                    except Exception:
                        pass
                if not started:
                    await reply({"error":"Истекло время выполнения запроса."},408)(scope,receive,guarded_send)
        except APIError as error:
            if not started:
                await reply({"error":error.message,**error.details},error.status)(scope,receive,guarded_send)
        except Exception as error:
            state["cancelled"].set()
            if self.telemetry and self.telemetry.enabled:
                from .core.telemetry import emit
                emit('api.error',level='ERROR',error_type=type(error).__name__)
            else: logger.error("Request failed (%s)",type(error).__name__)
            if not started:
                await reply({"error":"Сервис временно недоступен. Повторите позже."},503)(scope,receive,guarded_send)


def create_app(settings=None, *, clock=None):
    settings=settings or Settings.from_env()
    from .core.deployment import validate_runtime_profile
    validate_runtime_profile(settings)
    from .core.telemetry import Telemetry, TraceBoundary
    telemetry=Telemetry()
    @asynccontextmanager
    async def lifespan(app):
        telemetry.start()
        database=DatabasePool(settings,telemetry=telemetry)
        await run_in_threadpool(database.open)
        try:
            await run_in_threadpool(database.verify_schema)
        except Exception:
            await run_in_threadpool(database.close)
            telemetry.close()
            raise
        app.state.database=database
        app.state.catalog=initialize_catalog(settings)
        from .media.config import MediaSettings
        from .storages.s3 import S3MediaStore
        media_settings=MediaSettings.from_env()
        app.state.media_store=S3MediaStore(media_settings) if media_settings.enabled else None
        try:
            yield
        finally:
            if app.state.media_store is not None:
                app.state.media_store.close()
            app.state.catalog.close()
            await run_in_threadpool(database.close)
            await run_in_threadpool(telemetry.close)
    app=FastAPI(title="Analyst Lab API",version="3.0.0",lifespan=lifespan,
                docs_url=None,redoc_url=None,openapi_url=None)
    from .services.customer_model import CustomerModelSettings, LocalCustomerModel
    app.state.customer_model=LocalCustomerModel(CustomerModelSettings.from_env())
    app.state.settings=settings
    app.state.telemetry=telemetry
    if clock is not None:
        app.state.clock=clock
    app.add_middleware(RequestBoundary,settings=settings,telemetry=telemetry)
    app.add_middleware(TraceBoundary,telemetry=telemetry)
    @app.exception_handler(APIError)
    async def api_error(_request,error):
        return reply({"error":error.message,**error.details},error.status,
                     {"Retry-After":"60"} if error.status==429 else None)
    @app.exception_handler(Exception)
    async def unavailable(_request,error):
        if telemetry.enabled:
            from .core.telemetry import emit
            emit('api.error',level='ERROR',error_type=type(error).__name__)
        else: logger.error("API operation failed (%s)",type(error).__name__)
        return reply({"error":"Хранилище временно недоступно. Повторите позже."},503)
    @app.get("/healthz")
    def health(request:Request):
        try:
            with request.app.state.database.connect() as db:
                db.first("SELECT 1 AS healthy")
        except Exception:
            return reply({"status":"unavailable"},503)
        try:
            request.app.state.catalog.redis.ping()
            cache="redis"
        except Exception:
            cache="fallback"
        return reply({"status":"ok","storage":"postgresql","cache":cache})
    from .api.router import build_api_router
    app.include_router(build_api_router())
    @app.api_route("/{path:path}",methods=["GET","HEAD","POST","PUT","PATCH","DELETE","OPTIONS"])
    def missing(path:str):
        return reply({"error":"API-маршрут не найден."},404)
    return app
