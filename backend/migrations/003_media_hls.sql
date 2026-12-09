ALTER TABLE media_assets ADD COLUMN processing_phase TEXT;
ALTER TABLE media_assets ADD COLUMN scan_engine TEXT;
ALTER TABLE media_assets ADD COLUMN scan_db_version BIGINT;
ALTER TABLE media_assets ADD COLUMN scanned_at BIGINT;
ALTER TABLE media_assets ADD COLUMN hls_generation TEXT;
UPDATE media_assets SET scan_status='legacy' WHERE scan_status='not_configured';
ALTER TABLE media_assets ALTER COLUMN scan_status SET DEFAULT 'pending';
ALTER TABLE media_jobs ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'quarantine' CHECK (source_kind IN ('quarantine','verified'));
ALTER TABLE media_jobs ADD COLUMN scan_retries BIGINT NOT NULL DEFAULT 0;
CREATE TABLE media_renditions (
    asset_id TEXT NOT NULL REFERENCES media_assets(id),
    generation TEXT NOT NULL,
    path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    object_version TEXT NOT NULL,
    size BIGINT NOT NULL CHECK(size > 0),
    sha256 TEXT NOT NULL,
    PRIMARY KEY (asset_id,generation,path)
);
CREATE INDEX media_renditions_asset ON media_renditions(asset_id,generation);
