"""Compatibility imports; current routes live in app.api.v1.accounts."""
from app.api.v1.accounts import router, account_api
from app.services.accounts import lab_login_location, rate_limit, cleanup, require_admin, insert_session, rotate_previous
