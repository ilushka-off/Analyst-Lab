from __future__ import annotations

import ipaddress
import json
import math
import re
import time
from starlette.responses import JSONResponse

UUID_RE = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
PRIVATE_HEADERS = {"Cache-Control": "private, no-store", "Vary": "Authorization, Cookie", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"}
BEARER_CHALLENGE = 'Bearer realm="analyst-lab"'


def authentication_headers(status, headers):
    """One fixed, non-reflective challenge; preserve the explicit logout form."""
    if status != 401:
        return list(headers)
    explicit = any(key.lower() == b"www-authenticate" and value == b"Bearer" for key,value in headers)
    return [(key,value) for key,value in headers if key.lower() != b"www-authenticate"] + [
        (b"www-authenticate", b"Bearer" if explicit else BEARER_CHALLENGE.encode("ascii"))]


class APIError(Exception):
    def __init__(self, status, message, details=None):
        super().__init__(message)
        self.status = status
        self.message = message
        self.details = details or {}


def reply(data, status=200, headers=None):
    response = JSONResponse(data, status_code=status, headers={**PRIVATE_HEADERS, **(headers or {})})
    response.raw_headers = authentication_headers(status, response.raw_headers)
    return response


def now_ms(request=None):
    clock = getattr(getattr(getattr(request, "app", None), "state", None), "clock", None)
    return int(clock() if clock else time.time() * 1000)


def json_compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def read_json(request, allowed=None, max_bytes=650000):
    if not re.match(r"^application/json(?:\s*;|$)", request.headers.get("content-type", ""), re.I):
        raise APIError(415, "Передавайте JSON.")
    raw = getattr(request.state, "raw_body", b"")
    if len(raw) > max_bytes:
        raise APIError(413, "Слишком большой запрос.")
    if not raw:
        raise APIError(400, "Пустой запрос.")
    try:
        value = json.loads(raw.decode("utf-8"), parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
        if not isinstance(value, dict):
            raise ValueError()
        if allowed is not None and any(key not in allowed for key in value):
            raise APIError(400, "Запрос содержит неподдерживаемые поля.")
        # Reject malformed surrogate text before any persistence / hashing.
        json_compact(value).encode("utf-8")
        return value
    except APIError:
        raise
    except (ValueError, UnicodeError, RecursionError, OverflowError):
        raise APIError(400, "Не удалось прочитать JSON.") from None


def same_origin(request):
    if request.method in {"GET", "HEAD", "OPTIONS"}:
        return
    origins = request.headers.getlist("origin")
    if len(origins) != 1 or origins[0] != request.app.state.settings.public_origin or request.headers.get("sec-fetch-site") == "cross-site":
        raise APIError(403, "Запрос должен быть отправлен с этой страницы Analyst Lab.")


def client_ip(request):
    return getattr(request.state, "client_ip", "unknown")


def verified_client_ip(peer, forwarded, trust_proxy=""):
    try:
        address = ipaddress.ip_address(peer)
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
            address = address.ipv4_mapped
    except ValueError:
        return "unknown"
    trusted = set(filter(None, map(str.strip, trust_proxy.split(","))))
    if str(address) in trusted or ("loopback" in trusted and address.is_loopback):
        if forwarded is not None:
            try:
                if "," in forwarded:
                    raise ValueError()
                result = ipaddress.ip_address(forwarded.strip())
                return str(result.ipv4_mapped if isinstance(result, ipaddress.IPv6Address) and result.ipv4_mapped else result)
            except ValueError:
                raise APIError(400, "Некорректный адрес прокси.") from None
    return str(address)
