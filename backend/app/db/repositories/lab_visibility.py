"""Mutable catalogue curation, always read from PostgreSQL with bound values."""
from .base import BaseRepository


class LabVisibilityRepository(BaseRepository):
    def lock(self, *, shared=True):
        # A shared admission barrier also covers missing/default-visible rows.
        # Rare admin edits take the exclusive side; no stale new work can commit
        # after a successful hide. The fixed scope never incorporates user input.
        statement = "SELECT pg_advisory_xact_lock_shared(hashtextextended(%s,0))" if shared else "SELECT pg_advisory_xact_lock(hashtextextended(%s,0))"
        self.database.execute(statement, ("analyst:lab-visibility",))

    def all_flags(self):
        return self.database.all("SELECT lab,domain_id,exercise_id,hidden FROM lab_exercise_visibility")

    def for_lab(self, lab):
        return self.database.all("SELECT domain_id,exercise_id,hidden,version,updated_at FROM lab_exercise_visibility WHERE lab=%s", (lab,))

    def get(self, lab, domain, exercise_id):
        return self.database.first("SELECT hidden,version,updated_at FROM lab_exercise_visibility WHERE lab=%s AND domain_id=%s AND exercise_id=%s", (lab, domain, exercise_id))

    def save(self, lab, domain, exercise_id, hidden, version, user_id, now):
        return self.database.first("""INSERT INTO lab_exercise_visibility(lab,domain_id,exercise_id,hidden,version,updated_by,updated_at)
            VALUES(%s,%s,%s,%s,%s,%s,%s) ON CONFLICT(lab,domain_id,exercise_id)
            DO UPDATE SET hidden=EXCLUDED.hidden,version=EXCLUDED.version,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at
            RETURNING hidden,version,updated_at""", (lab, domain, exercise_id, hidden, version, user_id, now))
