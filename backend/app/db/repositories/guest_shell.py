"""Fresh room snapshots for navigation-only HTML grants."""
from .base import BaseRepository


class GuestShellRepository(BaseRepository):
    def interview_for_shell(self, room_id):
        return self.database.first('SELECT id,owner_user_id,created_by_user_id,candidate_hash,observer_hash,expires_at,report_expires_at,config_json FROM interview_sessions WHERE id=%s FOR SHARE', (room_id,))

    def live_for_shell(self, room_id):
        return self.database.first('SELECT id,lab,created_by_user_id,candidate_hash,observer_hash,expires_at FROM live_rooms WHERE id=%s FOR SHARE', (room_id,))
