"""Media persistence: parameter binding, row locks and unit-of-work operations."""
from .base import BaseRepository
from app.db.models.media import MediaAssetRow,MediaJobRow,MediaRenditionRow


class MediaRepository(BaseRepository):
    def find_lesson(self, lesson_id, *, lock=False):
        return self.database.first("SELECT * FROM learning_lessons WHERE id=%s" + (" FOR SHARE" if lock else ""), (lesson_id,))

    def list_lesson_assets(self, lesson_id, user_role) -> list[MediaAssetRow]:
        return self.database.all("SELECT * FROM media_assets WHERE lesson_id=%s AND deleted_at IS NULL AND (%s<>'student' OR status='ready') ORDER BY created_at,id", (lesson_id, user_role))

    def lock_owner_scope(self, value_1):
        return self.database.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s,0))', (value_1,))

    def expire_owner_uploads(self, now, user_id, lesson_id, now_4):
        return self.database.run("UPDATE media_assets SET status='rejected',error_code='upload_expired',updated_at=%s WHERE (owner_id=%s OR lesson_id=%s) AND status='pending_upload' AND expires_at<=%s", (now, user_id, lesson_id, now_4))

    def owner_usage(self, user_id):
        return self.database.first("SELECT COUNT(*) AS count,COALESCE(SUM(expected_size),0) AS bytes,COUNT(*) FILTER (WHERE status='pending_upload') AS pending FROM media_assets WHERE owner_id=%s AND status IN ('pending_upload','processing','ready') AND deleted_at IS NULL", (user_id,))

    def lesson_usage(self, lesson_id):
        return self.database.first("SELECT COUNT(*) AS count FROM media_assets WHERE lesson_id=%s AND status IN ('pending_upload','processing','ready') AND deleted_at IS NULL", (lesson_id,))

    def insert_upload(self, asset_id, lesson_id, user_id, name, kind, mime, size, key, now, now_10, value_11):
        return self.database.run("INSERT INTO media_assets(id,lesson_id,owner_id,name,kind,mime_type,expected_size,status,upload_key,created_at,updated_at,expires_at) VALUES(%s,%s,%s,%s,%s,%s,%s,'pending_upload',%s,%s,%s,%s)", (asset_id, lesson_id, user_id, name, kind, mime, size, key, now, now_10, value_11))

    def asset_lesson(self, asset_id):
        return self.database.first('SELECT lesson_id FROM media_assets WHERE id=%s', (asset_id,))

    def lock_asset(self, asset_id) -> MediaAssetRow | None:
        return self.database.first('SELECT * FROM media_assets WHERE id=%s FOR UPDATE', (asset_id,))

    def pin_upload(self, head_version, now, asset_id):
        return self.database.run("UPDATE media_assets SET status='processing',processing_phase='scanning',scan_status='pending',upload_version=%s,updated_at=%s WHERE id=%s", (head_version, now, asset_id))

    def enqueue_upload(self, value_1, asset_id, now, now_4, now_5):
        return self.database.run("INSERT INTO media_jobs(id,asset_id,status,run_after,created_at,updated_at) VALUES(%s,%s,'queued',%s,%s,%s)", (value_1, asset_id, now, now_4, now_5))

    def find_asset(self, asset_id) -> MediaAssetRow | None:
        return self.database.first('SELECT * FROM media_assets WHERE id=%s', (asset_id,))

    def soft_delete_asset(self, now, now_2, asset_id):
        return self.database.run("UPDATE media_assets SET status='deleted',processing_phase=NULL,deleted_at=COALESCE(deleted_at,%s),updated_at=%s WHERE id=%s", (now, now_2, asset_id))

    def cancel_asset_jobs(self, now, asset_id):
        return self.database.run("UPDATE media_jobs SET status='failed',lease_token=NULL,lease_until=NULL,error_code='deleted',updated_at=%s WHERE asset_id=%s AND status IN ('queued','processing')", (now, asset_id))

    def share_asset(self, asset_id) -> MediaAssetRow | None:
        return self.database.first('SELECT * FROM media_assets WHERE id=%s FOR SHARE', (asset_id,))

    def find_rendition(self, asset_id, asset_hls_generation, relative) -> MediaRenditionRow | None:
        return self.database.first('SELECT * FROM media_renditions WHERE asset_id=%s AND generation=%s AND path=%s', (asset_id, asset_hls_generation, relative))

    def expire_uploads(self, now, now_2):
        return self.database.run("UPDATE media_assets SET status='rejected',error_code='upload_expired',updated_at=%s WHERE status='pending_upload' AND expires_at<=%s", (now, now_2))

    def claimable_job(self, now, now_2) -> MediaJobRow | None:
        return self.database.first("SELECT j.*,a.upload_key,a.upload_version,a.object_key,a.object_version,a.mime_type,a.expected_size FROM media_jobs j JOIN media_assets a ON a.id=j.asset_id WHERE a.status='processing' AND a.deleted_at IS NULL AND j.attempts<3 AND ((j.status='queued' AND j.run_after<=%s) OR (j.status='processing' AND j.lease_until<=%s)) ORDER BY j.run_after,j.created_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1", (now, now_2))

    def exhausted_jobs(self, now):
        return self.database.all("SELECT j.id,j.asset_id FROM media_jobs j WHERE j.attempts>=3 AND ((j.status='processing' AND j.lease_until<=%s) OR j.status='queued') LIMIT 20", (now,))

    def try_lock_asset(self, row_asset_id):
        return self.database.first('SELECT id FROM media_assets WHERE id=%s FOR UPDATE SKIP LOCKED', (row_asset_id,))

    def try_lock_exhausted_job(self, row_id, now):
        return self.database.first("SELECT id FROM media_jobs WHERE id=%s AND attempts>=3 AND ((status='processing' AND lease_until<=%s) OR status='queued') FOR UPDATE SKIP LOCKED", (row_id, now))

    def fail_exhausted_job(self, now, row_id):
        return self.database.run("UPDATE media_jobs SET status='failed',error_code='processing_failed',lease_token=NULL,lease_until=NULL,updated_at=%s WHERE id=%s", (now, row_id))

    def reject_exhausted_asset(self, now, row_asset_id):
        return self.database.run("UPDATE media_assets SET status='rejected',error_code='processing_failed',updated_at=%s WHERE id=%s AND status='processing' AND deleted_at IS NULL", (now, row_asset_id))

    def claim_job(self, token, value_2, now, job_id):
        return self.database.run("UPDATE media_jobs SET status='processing',attempts=attempts+1,lease_token=%s,lease_until=%s,updated_at=%s WHERE id=%s", (token, value_2, now, job_id))

    def renew_lease(self, value_1, now, value_3, value_4, now_5):
        return self.database.run("UPDATE media_jobs SET lease_until=%s,updated_at=%s WHERE id=%s AND lease_token=%s AND status='processing' AND lease_until>%s AND EXISTS (SELECT 1 FROM media_assets a WHERE a.id=media_jobs.asset_id AND a.status='processing' AND a.deleted_at IS NULL)", (value_1, now, value_3, value_4, now_5))

    def record_scan(self, phase, scan_engine, scan_database_version, scan_scanned_at, now, job_asset_id, job_lease_token):
        return self.database.run("UPDATE media_assets SET processing_phase=%s,scan_status='clean',scan_engine=%s,scan_db_version=%s,scanned_at=%s,updated_at=%s WHERE id=%s AND status='processing' AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM media_jobs j WHERE j.asset_id=media_assets.id AND j.lease_token=%s AND j.status='processing')", (phase, scan_engine, scan_database_version, scan_scanned_at, now, job_asset_id, job_lease_token))

    def set_phase(self, phase, now, job_asset_id, job_lease_token):
        return self.database.run("UPDATE media_assets SET processing_phase=%s,updated_at=%s WHERE id=%s AND status='processing' AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM media_jobs j WHERE j.asset_id=media_assets.id AND j.lease_token=%s AND j.status='processing')", (phase, now, job_asset_id, job_lease_token))

    def asset_ownership(self, job_asset_id):
        return self.database.first('SELECT lesson_id,owner_id FROM media_assets WHERE id=%s', (job_asset_id,))

    def share_owner(self, parent_owner_id):
        return self.database.first('SELECT id,role FROM account_users WHERE id=%s FOR SHARE', (parent_owner_id,))

    def share_lesson_owner(self, parent_lesson_id):
        return self.database.first('SELECT owner_id FROM learning_lessons WHERE id=%s FOR SHARE', (parent_lesson_id,))

    def lock_job(self, job_id) -> MediaJobRow | None:
        return self.database.first('SELECT * FROM media_jobs WHERE id=%s FOR UPDATE', (job_id,))

    def fail_deleted_job(self, finished, job_id):
        return self.database.run("UPDATE media_jobs SET status='failed',error_code='deleted',lease_token=NULL,lease_until=NULL,updated_at=%s WHERE id=%s", (finished, job_id))

    def delete_renditions(self, asset_id):
        return self.database.run('DELETE FROM media_renditions WHERE asset_id=%s', (asset_id,))

    def insert_rendition(self, asset_id, outcome_generation, rendition_path, rendition_mime_type, rendition_object_key, rendition_object_version, rendition_size, rendition_sha256):
        return self.database.run('INSERT INTO media_renditions(asset_id,generation,path,mime_type,object_key,object_version,size,sha256) VALUES(%s,%s,%s,%s,%s,%s,%s,%s)', (asset_id, outcome_generation, rendition_path, rendition_mime_type, rendition_object_key, rendition_object_version, rendition_size, rendition_sha256))

    def publish_asset(self, key, version, size, digest, duration, scan, outcome_generation, finished, asset_id):
        return self.database.run("UPDATE media_assets SET status='ready',processing_phase=NULL,object_key=%s,object_version=%s,verified_size=%s,sha256=%s,duration_ms=%s,scan_status=%s,hls_generation=%s,error_code=NULL,updated_at=%s WHERE id=%s", (key, version, size, digest, duration, scan, outcome_generation, finished, asset_id))

    def complete_job(self, finished, job_id):
        return self.database.run("UPDATE media_jobs SET status='succeeded',lease_token=NULL,lease_until=NULL,error_code=NULL,updated_at=%s WHERE id=%s", (finished, job_id))

    def mark_scan_unavailable(self, failure, finished, asset_id):
        return self.database.run("UPDATE media_assets SET processing_phase='scanning',scan_status='unavailable',error_code=%s,updated_at=%s WHERE id=%s", (failure, finished, asset_id))

    def retry_scan(self, failure, value_2, finished, job_id):
        return self.database.run("UPDATE media_jobs SET status='queued',attempts=GREATEST(0,attempts-1),scan_retries=LEAST(scan_retries+1,1000),lease_token=NULL,lease_until=NULL,error_code=%s,run_after=%s,updated_at=%s WHERE id=%s", (failure, value_2, finished, job_id))

    def wake_scan_retries(self, now):
        """Only retryable AV holds; terminal findings and leases stay intact."""
        return self.database.run("UPDATE media_jobs j SET run_after=%s,updated_at=%s WHERE j.status='queued' AND j.error_code IN ('scan_unavailable','scan_database_stale') AND j.run_after>%s AND EXISTS (SELECT 1 FROM media_assets a WHERE a.id=j.asset_id AND a.status='processing' AND a.deleted_at IS NULL AND a.scan_status='unavailable' AND a.error_code IN ('scan_unavailable','scan_database_stale'))", (now, now, now))

    def retry_job(self, failure, value_2, finished, job_id):
        return self.database.run("UPDATE media_jobs SET status='queued',lease_token=NULL,lease_until=NULL,error_code=%s,run_after=%s,updated_at=%s WHERE id=%s", (failure, value_2, finished, job_id))

    def reject_asset(self, failure, failure_2, finished, asset_id):
        return self.database.run("UPDATE media_assets SET status='rejected',processing_phase=NULL,scan_status=CASE WHEN %s='malware' THEN 'infected' ELSE scan_status END,error_code=%s,updated_at=%s WHERE id=%s", (failure, failure_2, finished, asset_id))

    def fail_job(self, failure, finished, job_id):
        return self.database.run("UPDATE media_jobs SET status='failed',lease_token=NULL,lease_until=NULL,error_code=%s,updated_at=%s WHERE id=%s", (failure, finished, job_id))

    def cleanup_candidates(self, value_1, value_2):
        return self.database.all("SELECT id,upload_key,object_key,status,deleted_at,quarantine_cleaned_at,purged_at FROM media_assets WHERE status IN ('ready','rejected','deleted') AND created_at<%s AND (quarantine_cleaned_at IS NULL OR (status='deleted' AND deleted_at<%s AND purged_at IS NULL)) ORDER BY updated_at LIMIT 100", (value_1, value_2))

    def mark_quarantine_cleaned(self, now, row_id):
        return self.database.run('UPDATE media_assets SET quarantine_cleaned_at=%s WHERE id=%s AND quarantine_cleaned_at IS NULL', (now, row_id))

    def mark_purged(self, now, row_id):
        return self.database.run("UPDATE media_assets SET purged_at=%s WHERE id=%s AND status='deleted' AND purged_at IS NULL", (now, row_id))

    def reconcile_candidates(self, cursor, value_2):
        return self.database.all("SELECT id,object_key,hls_generation,status,deleted_at FROM media_assets WHERE id>%s AND status IN ('ready','rejected','deleted') AND updated_at<%s ORDER BY id LIMIT 100", (cursor, value_2))

    def lock_legacy_assets(self):
        return self.database.all("SELECT * FROM media_assets WHERE status='ready' AND deleted_at IS NULL AND (scan_status<>'clean' OR (kind='video' AND hls_generation IS NULL)) ORDER BY id FOR UPDATE", ())

    def mark_reprocessing(self, now, row_id):
        return self.database.run("UPDATE media_assets SET status='processing',processing_phase='scanning',scan_status='pending',error_code=NULL,updated_at=%s WHERE id=%s", (now, row_id))

    def enqueue_reprocessing(self, value_1, row_id, now, now_4, now_5):
        return self.database.run("INSERT INTO media_jobs(id,asset_id,status,source_kind,run_after,created_at,updated_at) VALUES(%s,%s,'queued','verified',%s,%s,%s) ON CONFLICT(asset_id) DO UPDATE SET status='queued',source_kind='verified',attempts=0,scan_retries=0,run_after=EXCLUDED.run_after,lease_token=NULL,lease_until=NULL,error_code=NULL,updated_at=EXCLUDED.updated_at", (value_1, row_id, now, now_4, now_5))

