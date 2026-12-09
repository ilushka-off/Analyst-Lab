"""Small repository unit of work preserving cancellation and row-lock semantics."""
from __future__ import annotations

from contextlib import contextmanager


def database_session(value):
    return value.database if isinstance(value, BaseRepository) else value


class BaseRepository:
    def __init__(self, database):
        self.database = database_session(database)

    @contextmanager
    def transaction(self):
        with self.database.transaction():
            yield self

    def ensure_active(self):
        self.database.ensure_active()
