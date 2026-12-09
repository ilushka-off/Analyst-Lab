"""Account and session persistence; authorization reads are never cached."""
from __future__ import annotations

from app.db.models.rows import AccountRow
from .base import BaseRepository


class AccountsRepository(BaseRepository):
    def account_for_session(self, token_hash, now, *, lock=False):
        return self.database.first(
            "SELECT u.id,u.email,u.name,u.role FROM account_sessions s "
            "JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version "
            "WHERE s.token_hash=%s AND s.expires_at>%s" + (" FOR SHARE OF s,u" if lock else ""),
            (token_hash, now))

    def account_for_access(self, token_hash, now, *, lock=False):
        return self.database.first(
            "SELECT u.id,u.email,u.name,u.role,s.token_hash AS parent_session_hash "
            "FROM account_access_tokens a "
            "JOIN account_sessions s ON s.token_hash=a.parent_session_hash "
            "JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version "
            "WHERE a.token_hash=%s AND a.expires_at>%s AND s.expires_at>%s" +
            (" FOR SHARE OF a,s,u" if lock else ""),
            (token_hash, now, now))

    def lock_refresh_parent(self, token_hash, now):
        # Every issuer takes the same exclusive parent lock, serializing the
        # token limit across tabs and processes. A revoked/version-stale parent
        # cannot issue another access credential.
        return self.database.first(
            "SELECT u.id,u.email,u.name,u.role,s.token_hash AS parent_session_hash "
            "FROM account_sessions s "
            "JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version "
            "WHERE s.token_hash=%s AND s.expires_at>%s FOR UPDATE OF s FOR SHARE OF u",
            (token_hash, now))

    def add_access(self, access, now, maximum):
        parent = access["parent_session_hash"]
        # Called after lock_refresh_parent (or within new-parent creation).
        self.database.run("DELETE FROM account_access_tokens WHERE parent_session_hash=%s AND expires_at<=%s", (parent, now))
        self.database.run(
            "DELETE FROM account_access_tokens WHERE token_hash IN ("
            "SELECT token_hash FROM account_access_tokens WHERE parent_session_hash=%s "
            "ORDER BY created_at DESC,token_hash DESC OFFSET %s)", (parent, maximum - 1))
        return self.database.run(
            "INSERT INTO account_access_tokens(token_hash,parent_session_hash,created_at,expires_at) VALUES(%s,%s,%s,%s)",
            tuple(access[key] for key in ("token_hash", "parent_session_hash", "created_at", "expires_at")))

    def take_rate_slot(self, key, maximum, window, now):
        return self.database.run(
            "INSERT INTO account_rate_limits(id,hits,expires_at) VALUES(%s,1,%s) "
            "ON CONFLICT(id) DO UPDATE SET hits=CASE WHEN account_rate_limits.expires_at<=%s THEN 1 ELSE account_rate_limits.hits+1 END, "
            "expires_at=CASE WHEN account_rate_limits.expires_at<=%s THEN EXCLUDED.expires_at ELSE account_rate_limits.expires_at END "
            "WHERE account_rate_limits.expires_at<=%s OR account_rate_limits.hits<%s",
            (key, now + window, now, now, now, maximum))

    def cleanup_expired(self, now):
        self.database.run("DELETE FROM account_access_tokens WHERE token_hash IN (SELECT token_hash FROM account_access_tokens WHERE expires_at<=%s LIMIT 100)", (now,))
        self.database.run("DELETE FROM account_sessions WHERE token_hash IN (SELECT token_hash FROM account_sessions WHERE expires_at<=%s LIMIT 100)", (now,))
        self.database.run("DELETE FROM account_rate_limits WHERE id IN (SELECT id FROM account_rate_limits WHERE expires_at<=%s LIMIT 100)", (now,))

    def lock_current_user_version(self, user_id, auth_version):
        return self.database.first("SELECT id FROM account_users WHERE id=%s AND auth_version=%s FOR SHARE", (user_id, auth_version))

    def add_session(self, session):
        return self.database.run("INSERT INTO account_sessions(token_hash,user_id,user_version,created_at,expires_at) VALUES(%s,%s,%s,%s,%s)",
                                 tuple(session[key] for key in ("token_hash", "user_id", "user_version", "created_at", "expires_at")))

    def delete_session(self, token_hash):
        return self.database.run("DELETE FROM account_sessions WHERE token_hash=%s", (token_hash,))

    def create_user(self, user_id, email, name, password_hash, now):
        return self.database.run("INSERT INTO account_users(id,email,name,password_hash,role,auth_version,created_at,updated_at) VALUES(%s,%s,%s,%s,'student',0,%s,%s)",
                                 (user_id, email, name, password_hash, now, now))

    def user_by_email(self, email) -> AccountRow | None:
        return self.database.first("SELECT * FROM account_users WHERE email=%s", (email,))

    def list_public_users(self):
        return self.database.all("SELECT id,email,name,role FROM account_users ORDER BY email,id")

    def lock_role_changes(self):
        self.database.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", ('analyst:learning-access',))
        return self.database.execute("SELECT pg_advisory_xact_lock(%s)", (619293001,))

    def user_for_update(self, user_id) -> AccountRow | None:
        return self.database.first("SELECT * FROM account_users WHERE id=%s FOR UPDATE", (user_id,))

    def administrator_count(self):
        return self.database.first("SELECT COUNT(*) AS count FROM account_users WHERE role='admin'")["count"]

    def change_role(self, user_id, role, now):
        if role != 'student':
            self.database.run("WITH revoked AS (UPDATE learning_group_members SET active=0,updated_at=%s WHERE user_id=%s AND active=1 RETURNING group_id) UPDATE learning_groups SET updated_at=GREATEST(updated_at+1,%s) WHERE id IN (SELECT group_id FROM revoked)", (now, user_id, now))
        return self.database.run("UPDATE account_users SET role=%s,auth_version=auth_version+1,updated_at=%s WHERE id=%s", (role, now, user_id))

    def revoke_user_sessions(self, user_id):
        return self.database.run("DELETE FROM account_sessions WHERE user_id=%s", (user_id,))

    def public_user(self, user_id):
        return self.database.first("SELECT id,email,name,role FROM account_users WHERE id=%s", (user_id,))
