"""Append-only submitted evidence and review state, serialized by the work row."""
from .base import BaseRepository


WORKFLOW_COLUMNS = "w.status AS review_status,w.version AS review_version,w.latest_submission_id AS review_latest_submission_id,w.submission_count AS review_submission_count,w.updated_at AS review_updated_at"


class SubmissionRepository(BaseRepository):
    def workflow(self, run_id):
        return self.database.first('SELECT * FROM learning_workflows WHERE run_id=%s', (run_id,))

    def list_submissions(self, run_id):
        return self.database.all('SELECT id,number,submitted_by,submitted_at,run_revision,comment FROM learning_submissions WHERE run_id=%s ORDER BY number', (run_id,))

    def submission(self, run_id, submission_id):
        return self.database.first('SELECT * FROM learning_submissions WHERE run_id=%s AND id=%s', (run_id, submission_id))

    def events(self, run_id):
        return self.database.all('SELECT id,submission_id,kind,text,author_id,author_name,author_role,created_at FROM learning_review_events WHERE run_id=%s ORDER BY created_at,id', (run_id,))

    def mutation(self, run_id, mutation_id):
        return self.database.first('SELECT author_id,signature,submission_id FROM learning_review_events WHERE run_id=%s AND mutation_id=%s', (run_id, mutation_id))

    def insert_submission(self, submission_id, run_id, number, user_id, now, revision, comment, config, state, assessment):
        self.database.run('INSERT INTO learning_submissions(id,run_id,number,submitted_by,submitted_at,run_revision,comment,config_json,state_json,assessment_json) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)', (submission_id, run_id, number, user_id, now, revision, comment, config, state, assessment))

    def set_workflow(self, run_id, status, version, submission_id, number, now):
        self.database.run('''INSERT INTO learning_workflows(run_id,status,version,latest_submission_id,submission_count,updated_at)
            VALUES(%s,%s,%s,%s,%s,%s) ON CONFLICT(run_id) DO UPDATE SET status=EXCLUDED.status,version=EXCLUDED.version,
            latest_submission_id=EXCLUDED.latest_submission_id,submission_count=EXCLUDED.submission_count,updated_at=EXCLUDED.updated_at''', (run_id, status, version, submission_id, number, now))

    def event(self, event_id, run_id, submission_id, kind, text, user, mutation_id, signature, now):
        self.database.run('''INSERT INTO learning_review_events(id,run_id,submission_id,kind,text,author_id,author_name,author_role,mutation_id,signature,created_at)
            VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)''', (event_id, run_id, submission_id, kind, text, user['id'], user['name'], user['role'], mutation_id, signature, now))

    def bump_work(self, run_id, now, config=None, state=None):
        if config is None:
            self.database.run('UPDATE interview_sessions SET revision=revision+1,updated_at=%s WHERE id=%s', (now, run_id))
        else:
            self.database.run('UPDATE interview_sessions SET config_json=%s,state_json=%s WHERE id=%s', (config, state, run_id))
