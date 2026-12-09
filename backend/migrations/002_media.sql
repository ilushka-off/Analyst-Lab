CREATE TABLE media_assets (
    id TEXT PRIMARY KEY,
    lesson_id TEXT NOT NULL REFERENCES learning_lessons(id),
    owner_id TEXT NOT NULL REFERENCES account_users(id),
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('document', 'video')),
    mime_type TEXT NOT NULL,
    expected_size BIGINT NOT NULL CHECK (expected_size > 0),
    status TEXT NOT NULL CHECK (status IN ('pending_upload', 'processing', 'ready', 'rejected', 'deleted')),
    upload_key TEXT NOT NULL UNIQUE,
    upload_version TEXT,
    object_key TEXT,
    object_version TEXT,
    verified_size BIGINT,
    sha256 TEXT,
    duration_ms BIGINT,
    scan_status TEXT NOT NULL DEFAULT 'not_configured',
    error_code TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    deleted_at BIGINT,
    quarantine_cleaned_at BIGINT,
    purged_at BIGINT,
    CHECK (status <> 'ready' OR (object_key IS NOT NULL AND object_version IS NOT NULL AND verified_size > 0 AND sha256 IS NOT NULL))
);
CREATE INDEX media_assets_lesson ON media_assets(lesson_id, created_at, id);
CREATE INDEX media_assets_owner ON media_assets(owner_id, status);
CREATE TABLE media_jobs (
    id TEXT PRIMARY KEY,
    asset_id TEXT NOT NULL UNIQUE REFERENCES media_assets(id),
    status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'succeeded', 'failed')),
    attempts BIGINT NOT NULL DEFAULT 0,
    run_after BIGINT NOT NULL,
    lease_token TEXT,
    lease_until BIGINT,
    error_code TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE INDEX media_jobs_claim ON media_jobs(status, run_after, lease_until);
