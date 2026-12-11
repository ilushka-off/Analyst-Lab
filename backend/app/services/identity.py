"""Account primitives compatible with existing Node-generated credentials.

Authorization always reads PostgreSQL; neither sessions nor roles are cached in
Redis. A write transaction can lock the verified session and user until commit,
so role changes and logout cannot race an already authorized database write.
"""
from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import threading

from fastapi import Request

from app.core.http import APIError, now_ms, same_origin
from app.db.repositories.accounts import AccountsRepository
from app.schemas.accounts import PublicAccountSchema

ACCOUNT_COOKIE = "analyst_session"
ACCOUNT_SESSION_TTL = 7 * 86400000
ACCOUNT_ACCESS_TTL = 15 * 60000
ACCOUNT_ACCESS_PREFIX = "al_access_"
ACCOUNT_ACCESS_LIMIT = 32
ACCOUNT_ROLES = {"student", "teacher", "interviewer", "admin"}
PASSWORD_PREFIX = "scrypt$16384$8$5$"
DUMMY_PASSWORD_HASH = PASSWORD_PREFIX + "00" * 16 + "$" + "00" * 32
_HASH_RE = re.compile(r"scrypt\$16384\$8\$5\$[a-f0-9]{32}\$[a-f0-9]{64}\Z")
_TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{43}\Z")
_ACCESS_RE = re.compile(r"(?i:Bearer) (al_access_[A-Za-z0-9_-]{43})\Z")
_CAPABILITY_RE = re.compile(r"(?i:Bearer) ([A-Za-z0-9_-]{43})\Z")
_EMAIL_RE = re.compile(r"[^\s@\x00-\x1f]+@[^\s@\x00-\x1f]+\.[^\s@\x00-\x1f]+\Z")
_password_slots = threading.BoundedSemaphore(8)
_password_worker = threading.Lock()
_JS_WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def js_length(value: str) -> int:
    """Existing limits count JavaScript UTF-16 code units, not Unicode scalars."""
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def js_trim(value: str) -> str:
    return value.strip(_JS_WHITESPACE)


def normalize_email(value):
    if not isinstance(value, str):
        raise APIError(400, "Укажите электронную почту.")
    email = js_trim(value).lower()
    if js_length(email) > 254 or not _EMAIL_RE.fullmatch(email):
        raise APIError(400, "Укажите корректную электронную почту.")
    return email


def normalize_name(value):
    if not isinstance(value, str) or not js_trim(value) or js_length(js_trim(value)) > 100 or re.search(r"[\x00-\x1f]", value):
        raise APIError(400, "Имя должно содержать от 1 до 100 символов.")
    return js_trim(value)


def validate_password(value, *, registration=True):
    valid = isinstance(value, str)
    if valid:
        try:
            encoded = value.encode("utf-8", errors="strict")
            valid = (12 if registration else 1) <= js_length(value) <= 128 and len(encoded) <= 512
        except UnicodeError:
            valid = False
    if not valid:
        raise APIError(400, "Пароль должен содержать от 12 до 128 символов." if registration else "Укажите пароль длиной до 128 символов.")
    return value


def _derive_password(password, salt):
    if not _password_slots.acquire(blocking=False):
        raise APIError(429, "Слишком много попыток входа. Повторите позже.")
    try:
        # Bound both queue size and simultaneous memory-hard jobs per process.
        with _password_worker:
            return hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=5, dklen=32, maxmem=32 * 1024 * 1024)
    finally:
        _password_slots.release()


def hash_password(password):
    validate_password(password)
    salt = secrets.token_bytes(16)
    return PASSWORD_PREFIX + salt.hex() + "$" + _derive_password(password, salt).hex()


def verify_password(password, stored):
    validate_password(password, registration=False)
    if not isinstance(stored, str) or not _HASH_RE.fullmatch(stored):
        return False
    parts = stored.split("$")
    return hmac.compare_digest(_derive_password(password, bytes.fromhex(parts[4])), bytes.fromhex(parts[5]))


def hash_token(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def refresh_cookie_token(request: Request):
    # Reject duplicate HTTP Cookie headers as well as duplicate cookie names.
    cookies = request.headers.getlist("cookie") if hasattr(request.headers, "getlist") else [request.headers.get("cookie", "")]
    if len(cookies) != 1:
        return None
    matches = [part.strip() for part in cookies[0].split(";") if part.strip().startswith(ACCOUNT_COOKIE + "=")]
    if len(matches) != 1:
        return None
    value = matches[0][len(ACCOUNT_COOKIE) + 1:]
    return value if _TOKEN_RE.fullmatch(value) else None


def public_account(row):
    return PublicAccountSchema.model_validate(row).model_dump() if row else None


def _single_header(request, name):
    values = request.headers.getlist(name)
    return values[0] if len(values) == 1 else None


def account_token(request: Request):
    """Return only a well-formed account access credential, never a cookie."""
    header = _single_header(request, "authorization")
    match = _ACCESS_RE.fullmatch(header) if header else None
    return match[1] if match else None


def _access_account(request, db, now=None, lock=False):
    token = account_token(request)
    if not token:
        return None
    stamp = now_ms(request) if now is None else now
    return AccountsRepository(db).account_for_access(hash_token(token), stamp, lock=lock)


def get_account(request, db, now=None, lock=False):
    """Protected JSON APIs authenticate only the explicit Bearer credential."""
    return public_account(_access_account(request, db, now=now, lock=lock))


def account_parent_session_hash(request, db, now=None):
    """Resolve an access credential to its parent for transactional work creation."""
    row = _access_account(request, db, now=now, lock=True)
    if not row:
        raise APIError(401, "Войдите в учётную запись.")
    return row["parent_session_hash"]


def get_navigation_account(request, db, now=None, lock=False):
    """Explicit GET/HEAD exception for the HTML gate and binary media only.

    If a caller supplies Authorization, it must be a valid account Bearer;
    an invalid header never silently falls back to the refresh cookie.
    """
    if request.method not in {"GET", "HEAD"}:
        return None
    if request.headers.getlist("authorization"):
        return get_account(request, db, now=now, lock=lock)
    token = refresh_cookie_token(request)
    if not token:
        return None
    stamp = now_ms(request) if now is None else now
    return public_account(AccountsRepository(db).account_for_session(hash_token(token), stamp, lock=lock))


def require_navigation_user(request, db, now=None, lock=False):
    user = get_navigation_account(request, db, now=now, lock=lock)
    if not user:
        raise APIError(401, "Войдите в учётную запись.")
    return user


def room_capability(request, header_name, db, now=None, lock=False):
    """Keep anonymous room capabilities separate from an account Bearer.

    An authenticated staff browser sends its room capability in the explicit
    room header; a guest keeps the original Authorization: Bearer <43 chars>.
    """
    capabilities = request.headers.getlist(header_name)
    if capabilities:
        if len(capabilities) != 1 or not _TOKEN_RE.fullmatch(capabilities[0]):
            raise APIError(401, "Откройте полную ссылку на собеседование.")
        require_user(request, db, now=now, lock=lock)
        return capabilities[0]
    header = _single_header(request, "authorization")
    match = _CAPABILITY_RE.fullmatch(header) if header else None
    if not match:
        raise APIError(401, "Откройте полную ссылку на собеседование.")
    return match[1]


def require_user(request, db, now=None, lock=False):
    user = get_account(request, db, now=now, lock=lock)
    if not user:
        raise APIError(401, "Войдите в учётную запись.")
    return user


def require_staff(request, db, now=None, lock=False):
    same_origin(request)
    user = require_user(request, db, now=now, lock=lock)
    if user["role"] not in {"teacher", "admin"}:
        raise APIError(403, "Это действие доступно преподавателю или администратору.")
    return user


def can_observe_invitation(user, room):
    """The new role sees only rooms it created; legacy staff keeps its policy."""
    return bool(user and (user["role"] in {"teacher", "admin"} or (
        user["role"] == "interviewer" and room.get("created_by_user_id") == user["id"])))


def require_interview_staff(request, db, now=None, lock=False, room=None):
    """Interview capability does not grant mentor or administrator permissions."""
    same_origin(request)
    user = require_user(request, db, now=now, lock=lock)
    if user["role"] not in {"teacher", "interviewer", "admin"}:
        raise APIError(403, "Проводить собеседования может собеседующий, преподаватель или администратор.")
    if room is not None and not can_observe_invitation(user, room):
        raise APIError(403, "Собеседующему доступны только созданные им сессии.")
    return user


def new_session(user_id, user_version, now):
    token = secrets.token_urlsafe(32)
    return {"token": token, "token_hash": hash_token(token), "user_id": user_id, "user_version": user_version, "created_at": now, "expires_at": now + ACCOUNT_SESSION_TTL}


def new_access(parent_session_hash, now):
    token = ACCOUNT_ACCESS_PREFIX + secrets.token_urlsafe(32)
    return {"token": token, "token_hash": hash_token(token),
            "parent_session_hash": parent_session_hash, "created_at": now,
            "expires_at": now + ACCOUNT_ACCESS_TTL}


def access_response(user, access):
    return {"user": public_account(user), "accessToken": access["token"],
            "tokenType": "Bearer", "expiresIn": ACCOUNT_ACCESS_TTL // 1000,
            "expiresAt": access["expires_at"]}


def session_cookie(request, session=None):
    secure = "; Secure" if request.app.state.settings.public_origin.startswith("https:") else ""
    value = session["token"] if session else ""
    expiry = "; Max-Age=" + str(ACCOUNT_SESSION_TTL // 1000) if session else "; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT"
    return f"{ACCOUNT_COOKIE}={value}; Path=/; HttpOnly; SameSite=Lax{secure}{expiry}"


# Transitional spelling aliases for administrative migration tools.
hash_account_token = hash_token
