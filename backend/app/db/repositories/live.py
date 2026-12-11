"""Parameterized persistence operations; authorization lives in the service."""
from .base import BaseRepository


class LiveRepository(BaseRepository):
    def lock_scope(self, scope):
        return self.database.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s,0))', (scope,))

    def delete_expired_rooms(self, now):
        return self.database.run('DELETE FROM live_rooms WHERE id IN (SELECT id FROM live_rooms WHERE expires_at<=%s LIMIT 1000)', (now,))

    def delete_expired_limits(self, now):
        return self.database.run('DELETE FROM live_room_limits WHERE id IN (SELECT id FROM live_room_limits WHERE expires_at<=%s LIMIT 1000)', (now,))

    def increment_daily_quota(self, quota_key, expires_at):
        return self.database.first('INSERT INTO live_room_limits(id,hits,expires_at) VALUES(%s,1,%s) ON CONFLICT(id) DO UPDATE SET hits=live_room_limits.hits+1 RETURNING hits', (quota_key, expires_at))

    def count_active_rooms(self, now):
        return self.database.first('SELECT COUNT(*) AS count FROM live_rooms WHERE expires_at>%s', (now,))

    def insert_room(self, room_id, lab, task_json, candidate_hash, observer_hash, created_at, expires_at, updated_at, created_by_user_id):
        return self.database.run('INSERT INTO live_rooms(id,lab,task_json,candidate_hash,observer_hash,created_at,expires_at,updated_at,created_by_user_id) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s)', (room_id, lab, task_json, candidate_hash, observer_hash, created_at, expires_at, updated_at, created_by_user_id))

    def lock_room(self, room_id):
        return self.database.first('SELECT * FROM live_rooms WHERE id=%s FOR UPDATE', (room_id,))

    def delete_expired_room(self, room_id, now):
        return self.database.run('DELETE FROM live_rooms WHERE id=%s AND expires_at<=%s', (room_id, now))

    def mark_presence(self, seen_at, room_id, *, column):
        if column not in {'candidate_seen_at','observer_seen_at'}:
            raise ValueError('Invalid presence column')
        return self.database.run(f'UPDATE live_rooms SET {column}=%s WHERE id=%s', (seen_at, room_id))

    def compare_and_save(self, state_json, mutation_id, updated_at, seen_at, room_id, revision, now):
        return self.database.run('UPDATE live_rooms SET state_json=%s,revision=revision+1,last_mutation_id=%s,updated_at=%s,candidate_seen_at=%s WHERE id=%s AND revision=%s AND expires_at>%s', (state_json, mutation_id, updated_at, seen_at, room_id, revision, now))

    def find_room(self, room_id):
        return self.database.first('SELECT * FROM live_rooms WHERE id=%s', (room_id,))
