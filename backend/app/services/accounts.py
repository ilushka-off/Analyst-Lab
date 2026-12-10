"""Account API with short-lived Bearer access and an HttpOnly refresh parent."""
from __future__ import annotations

import re
import uuid
from urllib.parse import unquote, urlencode

from fastapi import Request
from starlette.responses import Response

from app.core.http import APIError, client_ip, now_ms, read_json, reply, same_origin
from app.services.identity import (ACCOUNT_ACCESS_LIMIT, ACCOUNT_ROLES, DUMMY_PASSWORD_HASH,
                      access_response, account_token, get_navigation_account, hash_password, hash_token,
                      new_access, new_session, normalize_email, normalize_name, public_account,
                      refresh_cookie_token, require_user, session_cookie, validate_password, verify_password)

from app.db.repositories.accounts import AccountsRepository
from app.schemas.accounts import RegistrationSchema, LoginSchema, AccountRoleSchema
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z")
LAB_ROUTES = {"/", "/index.html", "/interview", "/interview.html", "/sql", "/sql.html", "/api", "/api.html", "/lab", "/lab.html"}


def lab_login_location(original_uri):
    target = "/interview"
    if isinstance(original_uri, str):
        try:
            valid = bool(original_uri) and len(original_uri.encode("utf-8")) <= 4096
            valid = valid and not re.search(r"[\x00-\x1f\x7f\\#]", original_uri)
            # urllib tolerates malformed percent escapes; the previous API did not.
            valid = valid and not re.search(r"%(?![0-9A-Fa-f]{2})", original_uri)
            decoded = unquote(original_uri, errors="strict")
            valid = valid and original_uri.split("?", 1)[0] in LAB_ROUTES and not re.search(r"[\x00-\x1f\x7f\\]", decoded)
            if valid:
                target = original_uri
        except (ValueError, UnicodeError):
            pass
    return "/learning?" + urlencode({"returnTo": target})


def rate_limit(db, scope, value, maximum, window, now):
    if not AccountsRepository(db).take_rate_slot(scope + ":" + hash_token(value), maximum, window, now):
        raise APIError(429, "Слишком много попыток. Повторите позже.")



def cleanup(db, now):
    AccountsRepository(db).cleanup_expired(now)



def require_admin(request, db, now, lock=False):
    user = require_user(request, db, now=now, lock=lock)
    if user["role"] != "admin":
        raise APIError(403, "Управлять пользователями может только администратор.")
    return user


def insert_session(db, user, session):
    repository = AccountsRepository(db)
    if not repository.lock_current_user_version(user["id"], user["auth_version"]):
        raise APIError(409, "Права аккаунта изменились. Войдите ещё раз.")
    repository.add_session(session)



def rotate_previous(request, db):
    previous = refresh_cookie_token(request)
    if previous:
        AccountsRepository(db).delete_session(hash_token(previous))


class AccountService:
    def __init__(self, repository):
        self.repository = repository

    def handle(self, request: Request, path: str = ""):
        same_origin(request)
        path = path.removesuffix("/")
        now = now_ms(request)
        db = self.repository
        if path == "lab-access" and request.method == "GET":
            user = get_navigation_account(request, db, now=now)
            headers = {"Cache-Control": "private, no-store", "Vary": "Authorization, Cookie", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"}
            if not user:
                headers["X-Lab-Login"] = lab_login_location(request.headers.get("x-original-uri"))
            return Response(status_code=204 if user else 401, headers=headers)

        if path == "config" and request.method == "GET":
            from app.core.deployment import account_policy
            return reply(account_policy(request.app.state.settings))

        if path == "me" and request.method == "GET":
            return reply({"user": require_user(request, db, now=now)})

        if path == "refresh" and request.method == "POST":
            token = refresh_cookie_token(request)
            if not token:
                raise APIError(401, "Войдите в учётную запись.")
            with db.transaction():
                user = db.lock_refresh_parent(hash_token(token), now)
                if not user:
                    raise APIError(401, "Сессия истекла. Войдите в учётную запись.")
                access = new_access(user["parent_session_hash"], now)
                db.add_access(access, now, ACCOUNT_ACCESS_LIMIT)
            # Parent lifetime and cookie are absolute; refreshing another tab
            # neither rotates the parent nor extends its seven-day deadline.
            return reply(access_response(user, access))

        if path == "register" and request.method == "POST":
            if not request.app.state.settings.registration_enabled:
                raise APIError(403, "Самостоятельная регистрация отключена. Обратитесь к администратору.", {"code": "REGISTRATION_DISABLED"})
            value = read_json(request, allowed=["email", "password", "name"], max_bytes=8192)
            data = RegistrationSchema(email=normalize_email(value.get("email")), name=normalize_name(value.get("name")), password=validate_password(value.get("password")))
            email, name, password = data.email, data.name, data.password
            cleanup(db, now)
            rate_limit(db, "register-ip", client_ip(request), 10, 3600000, now)
            password_hash = hash_password(password)
            user = {"id": str(uuid.uuid4()), "email": email, "name": name, "role": "student", "auth_version": 0}
            session = new_session(user["id"], 0, now)
            try:
                with db.transaction():
                    db.create_user(user["id"], email, name, password_hash, now)
                    insert_session(db, user, session)
                    rotate_previous(request, db)
                    access = new_access(session["token_hash"], now)
                    db.add_access(access, now, ACCOUNT_ACCESS_LIMIT)
            except Exception as error:
                if getattr(error, "sqlstate", None) == "23505" and getattr(getattr(error, "diag", None), "constraint_name", "") == "account_users_email_unique":
                    raise APIError(409, "Аккаунт с этой почтой уже существует.") from None
                raise
            return reply(access_response(user, access), 201, {"Set-Cookie": session_cookie(request, session)})

        if path == "login" and request.method == "POST":
            value = read_json(request, allowed=["email", "password"], max_bytes=8192)
            data = LoginSchema(email=normalize_email(value.get("email")), password=validate_password(value.get("password"), registration=False))
            email, password = data.email, data.password
            cleanup(db, now)
            rate_limit(db, "login-ip", client_ip(request), 30, 900000, now)
            rate_limit(db, "login-email", email, 10, 900000, now)
            user = db.user_by_email(email)
            verified = verify_password(password, user["password_hash"] if user else DUMMY_PASSWORD_HASH)
            if not user or not verified:
                raise APIError(401, "Неверная почта или пароль.")
            session = new_session(user["id"], user["auth_version"], now)
            with db.transaction():
                insert_session(db, user, session)
                rotate_previous(request, db)
                access = new_access(session["token_hash"], now)
                db.add_access(access, now, ACCOUNT_ACCESS_LIMIT)
            return reply(access_response(user, access), 200, {"Set-Cookie": session_cookie(request, session)})

        if path == "logout" and request.method == "POST":
            # API-only clients have no refresh cookie. Resolve the valid access
            # credential to its stored parent hash; never expose a parent token.
            access = account_token(request)
            supplied_access = bool(request.headers.getlist("authorization"))
            with db.transaction():
                row = db.account_for_access(hash_token(access), now) if access else None
                parents = {row["parent_session_hash"]} if row else set()
                cookie = refresh_cookie_token(request)
                if cookie:
                    parents.add(hash_token(cookie))
                for parent in sorted(parents):
                    db.delete_session(parent)
            response_headers = {"Set-Cookie": session_cookie(request)}
            if supplied_access and not row:
                # Explicit cookie cleanup remains allowed on this control-plane
                # endpoint, but an invalid/expired Bearer is never authenticated.
                response_headers["WWW-Authenticate"] = "Bearer"
                return reply({"error": "Access-token недействителен или истёк."}, 401, response_headers)
            return reply({"user": None}, headers=response_headers)

        if path == "users" and request.method == "GET":
            require_admin(request, db, now)
            return reply({"users": [public_account(user) for user in db.list_public_users()]})

        match = re.fullmatch(r"users/([^/]+)", path)
        if match and request.method == "PATCH":
            if not UUID.fullmatch(match[1]):
                raise APIError(404, "Пользователь не найден.")
            actor = require_admin(request, db, now)
            value = read_json(request, allowed=["role"], max_bytes=8192)
            role = value.get("role")
            if not isinstance(role, str) or role not in ACCOUNT_ROLES:
                raise APIError(400, "Выберите роль student, teacher, interviewer или admin.")
            role = AccountRoleSchema(role=role).role
            rate_limit(db, "roles-admin", actor["id"], 30, 60000, now)
            with db.transaction():
                # Serialize all role changes so two admins cannot concurrently
                # demote one another after each observing an admin count of two.
                db.lock_role_changes()
                actor = require_admin(request, db, now, lock=True)
                target = db.user_for_update(match[1])
                if not target:
                    raise APIError(404, "Пользователь не найден.")
                if target["role"] == role:
                    return reply({"user": public_account(target)})
                if target["role"] == "admin" and role != "admin" and db.administrator_count() <= 1:
                    raise APIError(409, "Роль не изменена: нельзя снять последнего администратора или права уже изменились. Обновите список.")
                db.change_role(target["id"], role, now)
                db.revoke_user_sessions(target["id"])
                changed = db.public_user(target["id"])
            return reply({"user": public_account(changed)}, headers={"Set-Cookie": session_cookie(request)} if actor["id"] == target["id"] else None)

        return reply({"error": "Страница не найдена."}, 404)
