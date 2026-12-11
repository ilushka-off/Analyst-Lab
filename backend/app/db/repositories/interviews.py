"""Parameterized persistence operations; authorization lives in the service."""
from .base import BaseRepository


class InterviewRepository(BaseRepository):
    def history_for_session(self, session_id):
        return self.database.all('SELECT id,stage_id,attempt,reason,created_at FROM interview_history WHERE session_id=%s ORDER BY created_at DESC,history_order DESC LIMIT 100', (session_id,))

    def lock_scope(self, scope):
        return self.database.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s,0))', (scope,))

    def lock_active_student(self, token_hash, now, user_id):
        return self.database.first("SELECT u.id FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=%s AND s.expires_at>%s AND u.id=%s AND u.role='student' FOR SHARE OF s,u", (token_hash, now, user_id))

    def lock_active_practice_owner(self, token_hash, now, user_id):
        return self.database.first("SELECT u.id FROM account_sessions s JOIN account_users u ON u.id=s.user_id AND u.auth_version=s.user_version WHERE s.token_hash=%s AND s.expires_at>%s AND u.id=%s AND u.role IN ('student','interviewer') FOR SHARE OF s,u", (token_hash, now, user_id))

    def find_owned_work(self, owner_id, homework_id, practice_key):
        return self.database.first('SELECT id FROM interview_sessions WHERE owner_user_id=%s AND (homework_id=%s OR practice_key=%s)', (owner_id, homework_id, practice_key))

    def count_owned_works(self, owner_id):
        return self.database.first('SELECT COUNT(*) AS count FROM interview_sessions WHERE owner_user_id=%s', (owner_id,))

    def insert_owned_work(self, interview_id, config_json, state_json, candidate_hash, observer_hash, created_at, expires_at, report_expires_at, updated_at, owner_id, teacher_id, homework_id, practice_key):
        return self.database.run("INSERT INTO interview_sessions\n          (id,config_json,state_json,assessment_json,mutation_log_json,candidate_hash,observer_hash,created_at,expires_at,report_expires_at,updated_at,owner_user_id,teacher_user_id,homework_id,practice_key)\n          VALUES (%s,%s,%s,'{}','[]',%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING", (interview_id, config_json, state_json, candidate_hash, observer_hash, created_at, expires_at, report_expires_at, updated_at, owner_id, teacher_id, homework_id, practice_key))

    def find_created_owned_work(self, owner_id, homework_id, practice_key, interview_id):
        return self.database.first('SELECT id FROM interview_sessions WHERE owner_user_id=%s AND (homework_id=%s OR practice_key=%s OR id=%s)', (owner_id, homework_id, practice_key, interview_id))

    def delete_expired_invitation_history(self, now):
        return self.database.run('DELETE FROM interview_history WHERE id IN (SELECT h.id FROM interview_history h JOIN interview_sessions s ON s.id=h.session_id WHERE h.expires_at<=%s AND s.owner_user_id IS NULL LIMIT 1000)', (now,))

    def delete_expired_invitations(self, now):
        return self.database.run('DELETE FROM interview_sessions WHERE id IN (SELECT id FROM interview_sessions WHERE report_expires_at<=%s AND owner_user_id IS NULL LIMIT 100)', (now,))

    def delete_expired_limits(self, now):
        return self.database.run('DELETE FROM live_room_limits WHERE id IN (SELECT id FROM live_room_limits WHERE expires_at<=%s LIMIT 1000)', (now,))

    def increment_daily_quota(self, quota_key, expires_at):
        return self.database.first('INSERT INTO live_room_limits(id,hits,expires_at) VALUES(%s,1,%s) ON CONFLICT(id) DO UPDATE SET hits=live_room_limits.hits+1 RETURNING hits', (quota_key, expires_at))

    def count_active_invitations(self, now):
        return self.database.first('SELECT COUNT(*) AS count FROM interview_sessions WHERE report_expires_at>%s', (now,))

    def insert_invitation(self, interview_id, config_json, state_json, candidate_hash, observer_hash, created_at, expires_at, report_expires_at, updated_at, created_by_user_id):
        return self.database.run("INSERT INTO interview_sessions(id,config_json,state_json,assessment_json,mutation_log_json,candidate_hash,observer_hash,created_at,expires_at,report_expires_at,updated_at,created_by_user_id) VALUES(%s,%s,%s,'{}','[]',%s,%s,%s,%s,%s,%s,%s)", (interview_id, config_json, state_json, candidate_hash, observer_hash, created_at, expires_at, report_expires_at, updated_at, created_by_user_id))

    def find_session(self, interview_id):
        return self.database.first('SELECT * FROM interview_sessions WHERE id=%s', (interview_id,))

    def latest_history_time(self, session_id, stage_id):
        return self.database.first('SELECT created_at FROM interview_history WHERE session_id=%s AND stage_id=%s ORDER BY created_at DESC,history_order DESC LIMIT 1', (session_id, stage_id))

    def compare_and_save(self, config_json, state_json, assessment_json, mutation_log_json, mutation_id, updated_at, seen_at, interview_id, revision, owner_id, now, *, column):
        if column not in {'candidate_seen_at','observer_seen_at'}:
            raise ValueError('Invalid presence column')
        return self.database.run(f'UPDATE interview_sessions SET config_json=%s,state_json=%s,assessment_json=%s,mutation_log_json=%s,revision=revision+1,last_mutation_id=%s,updated_at=%s,{column}=%s WHERE id=%s AND revision=%s AND owner_user_id IS NOT DISTINCT FROM %s AND (owner_user_id IS NOT NULL OR expires_at>%s)', (config_json, state_json, assessment_json, mutation_log_json, mutation_id, updated_at, seen_at, interview_id, revision, owner_id, now))

    def insert_history(self, entry_id, session_id, stage_id, attempt, reason, snapshot_json, created_at, expires_at):
        return self.database.run('INSERT INTO interview_history(id,session_id,stage_id,attempt,reason,snapshot_json,created_at,expires_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s)', (entry_id, session_id, stage_id, attempt, reason, snapshot_json, created_at, expires_at))

    def trim_history(self, session_id, keep_session_id):
        return self.database.run('DELETE FROM interview_history WHERE session_id=%s AND id NOT IN (SELECT id FROM interview_history WHERE session_id=%s ORDER BY created_at DESC,history_order DESC LIMIT 100)', (session_id, keep_session_id))

    def lock_session(self, interview_id):
        return self.database.first('SELECT * FROM interview_sessions WHERE id=%s FOR UPDATE', (interview_id,))

    def delete_session_history(self, interview_id):
        return self.database.run('DELETE FROM interview_history WHERE session_id=%s', (interview_id,))

    def delete_expired_invitation(self, interview_id, now):
        return self.database.run('DELETE FROM interview_sessions WHERE id=%s AND owner_user_id IS NULL AND report_expires_at<=%s', (interview_id, now))

    def mark_presence(self, seen_at, interview_id, *, column):
        if column not in {'candidate_seen_at','observer_seen_at'}:
            raise ValueError('Invalid presence column')
        return self.database.run(f'UPDATE interview_sessions SET {column}=%s WHERE id=%s', (seen_at, interview_id))

    def find_history_entry(self, session_id, history_id):
        return self.database.first('SELECT * FROM interview_history WHERE session_id=%s AND id=%s', (session_id, history_id))
