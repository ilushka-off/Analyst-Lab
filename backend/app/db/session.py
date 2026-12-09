from __future__ import annotations

from contextlib import contextmanager
import time
import threading
from psycopg.rows import dict_row
from psycopg.conninfo import conninfo_to_dict
from psycopg_pool import ConnectionPool
from app.core.http import APIError
from app.core.schema import expected_versions
from opentelemetry.trace import Status, StatusCode
from app.core.telemetry import current_ids, emit
import re


class Database:
    """One borrowed PostgreSQL connection. All values use native bind parameters."""

    def __init__(self, connection, cancelled=None, deadline=None, telemetry=None):
        self.connection = connection
        self.cancelled = cancelled
        self.deadline = deadline
        self.telemetry = telemetry
        self._lease_lock = threading.Lock()
        self._leased = True

    def cancel(self):
        # A timed-out request must never cancel a connection already returned
        # to the pool and borrowed by another user.
        with self._lease_lock:
            if self._leased:
                self.connection.cancel()

    def release(self):
        with self._lease_lock:
            self._leased = False

    def ensure_active(self):
        if (self.cancelled is not None and self.cancelled.is_set()) or (self.deadline is not None and time.monotonic() >= self.deadline):
            raise APIError(408, "Запрос прерван. Повторите действие.")

    def execute(self, sql, params=()):
        self.ensure_active()
        if not self.telemetry or not self.telemetry.tracer:
            return self.connection.execute(sql, params)
        token = re.match(r'\s*([A-Za-z]+)', sql) if isinstance(sql,str) else None
        operation = token[1].upper() if token and token[1].upper() in {'SELECT','INSERT','UPDATE','DELETE'} else 'QUERY'
        started = time.monotonic()
        failure = {}
        with self.telemetry.db_span(operation) as span:
            try: return self.connection.execute(sql,params)
            except BaseException as error:
                failure['error_type'] = type(error).__name__
                state = getattr(error,'sqlstate',None)
                if isinstance(state,str) and re.fullmatch('[A-Z0-9]{5}',state): failure['error_code']=state
                if span:
                    span.set_status(Status(StatusCode.ERROR))
                    span.set_attribute('error.type',failure['error_type'])
                    if 'error_code' in failure: span.set_attribute('db.response.status_code',failure['error_code'])
                raise
            finally:
                if span: emit('db.'+operation,service=self.telemetry.service,level='error' if failure else 'info',duration_ms=round((time.monotonic()-started)*1000,3),**failure)

    def first(self, sql, params=()):
        return self.execute(sql, params).fetchone()

    def all(self, sql, params=()):
        return self.execute(sql, params).fetchall()

    def run(self, sql, params=()):
        return self.execute(sql, params).rowcount

    @contextmanager
    def transaction(self):
        self.ensure_active()
        with self.connection.transaction():
            yield self
            self.ensure_active()


class DatabasePool:
    def __init__(self, settings, telemetry=None):
        self.telemetry = telemetry
        self.application_name = 'analyst_api'
        # Preserve trusted DSN options such as search_path. Pool keyword options
        # replace URI/keyword DSN options, so append our limits after them.
        configured_options = conninfo_to_dict(settings.database_url).get('options', '')
        limits = f"-c statement_timeout={settings.database_timeout_ms} -c lock_timeout=5000 -c idle_in_transaction_session_timeout=30000"
        connection_options = f"{configured_options} {limits}" if configured_options else limits
        self.pool = ConnectionPool(
            conninfo=settings.database_url,
            min_size=settings.pool_min_size,
            max_size=settings.pool_max_size,
            timeout=5,
            max_waiting=100,
            open=False,
            reset=self._reset if telemetry and telemetry.enabled else None,
            kwargs={"autocommit": True, "row_factory": dict_row,
                    "connect_timeout": 5,
                    "options": connection_options},
        )

    def _reset(self, connection):
        # Psycopg invokes reset after commit/rollback, before putting this connection back.
        # An exception makes the pool discard it instead of leaking a prior trace to another user.
        connection.execute("SELECT set_config('application_name',%s,false)",(self.application_name,))

    def open(self):
        self.pool.open(wait=True, timeout=10)

    def verify_schema(self):
        with self.connect() as db:
            rows=db.all("SELECT version,checksum FROM schema_migrations ORDER BY version")
            if rows != expected_versions():
                raise RuntimeError("PostgreSQL schema version does not match this backend; run the explicit migration")

    def close(self):
        self.pool.close()

    @contextmanager
    def connect(self, cancelled=None, deadline=None):
        with self.pool.connection() as connection:
            if self.telemetry and self.telemetry.enabled:
                trace_id = current_ids().get('trace_id')
                name = self.application_name + (' trace='+trace_id if trace_id else '')
                connection.execute("SELECT set_config('application_name',%s,false)",(name,))
            database = Database(connection, cancelled, deadline, self.telemetry)
            try:
                yield database
            finally:
                database.release()


@contextmanager
def get_db(request):
    with request.app.state.database.connect(getattr(request.state,"cancelled",None), getattr(request.state,"deadline",None)) as database:
        handles = getattr(request.state,"db_handles",None)
        if handles is not None:
            handles.append(database)
        try:
            yield database
        finally:
            if handles is not None:
                handles.remove(database)
