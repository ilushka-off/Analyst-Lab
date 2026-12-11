#!/bin/sh
# The PostgreSQL entrypoint invokes this only on a NEW empty volume.
set -eu
for value in "${POSTGRES_PASSWORD:?}" "${POSTGRES_APP_PASSWORD:?}"; do
  case "$value" in *[!A-Za-z0-9_-]*|'') echo "Use URL-safe generated database secrets." >&2; exit 1;; esac
  [ "${#value}" -ge 32 ] || { echo "Database secrets must be at least 32 characters." >&2; exit 1; }
done
[ "$POSTGRES_PASSWORD" != "$POSTGRES_APP_PASSWORD" ] || { echo "Owner and application passwords must differ." >&2; exit 1; }
ddl_checksum=$(sha256sum /opt/analyst/migrations/001_initial.sql | cut -d ' ' -f 1)
media_checksum=$(sha256sum /opt/analyst/migrations/002_media.sql | cut -d ' ' -f 1)
hls_checksum=$(sha256sum /opt/analyst/migrations/003_media_hls.sql | cut -d ' ' -f 1)
learning_checksum=$(sha256sum /opt/analyst/migrations/004_learning_courses.sql | cut -d ' ' -f 1)
visibility_checksum=$(sha256sum /opt/analyst/migrations/005_lab_visibility.sql | cut -d ' ' -f 1)
submissions_checksum=$(sha256sum /opt/analyst/migrations/006_work_submissions.sql | cut -d ' ' -f 1)
statistics_checksum=$(sha256sum /opt/analyst/migrations/007_statistics_indexes.sql | cut -d ' ' -f 1)
access_checksum=$(sha256sum /opt/analyst/migrations/008_account_access_tokens.sql | cut -d ' ' -f 1)
imports_checksum=$(sha256sum /opt/analyst/migrations/009_catalog_imports.sql | cut -d ' ' -f 1)
interviewer_checksum=$(sha256sum /opt/analyst/migrations/010_interviewer_role.sql | cut -d ' ' -f 1)
psql --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set=app_password="$POSTGRES_APP_PASSWORD" --set=ddl_checksum="$ddl_checksum" --set=media_checksum="$media_checksum" --set=hls_checksum="$hls_checksum" --set=learning_checksum="$learning_checksum" \
  --set=visibility_checksum="$visibility_checksum" --set=submissions_checksum="$submissions_checksum" --set=statistics_checksum="$statistics_checksum" --set=access_checksum="$access_checksum" --set=imports_checksum="$imports_checksum" --set=interviewer_checksum="$interviewer_checksum" <<'SQL'
BEGIN;
CREATE ROLE analyst_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
REVOKE ALL ON DATABASE analyst FROM PUBLIC;
GRANT CONNECT ON DATABASE analyst TO analyst_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO analyst_app;
\i /opt/analyst/migrations/001_initial.sql
\i /opt/analyst/migrations/002_media.sql
\i /opt/analyst/migrations/003_media_hls.sql
\i /opt/analyst/migrations/004_learning_courses.sql
\i /opt/analyst/migrations/005_lab_visibility.sql
\i /opt/analyst/migrations/006_work_submissions.sql
\i /opt/analyst/migrations/007_statistics_indexes.sql
\i /opt/analyst/migrations/008_account_access_tokens.sql
\i /opt/analyst/migrations/009_catalog_imports.sql
\i /opt/analyst/migrations/010_interviewer_role.sql
CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,checksum TEXT NOT NULL,applied_at BIGINT NOT NULL);
CREATE TABLE data_migrations(source_id TEXT PRIMARY KEY,source_sha256 TEXT NOT NULL,manifest_json TEXT NOT NULL,imported_at BIGINT NOT NULL);
INSERT INTO schema_migrations VALUES('001_initial', :'ddl_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
INSERT INTO schema_migrations VALUES('002_media', :'media_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
INSERT INTO schema_migrations VALUES('003_media_hls', :'hls_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
INSERT INTO schema_migrations VALUES('004_learning_courses', :'learning_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
INSERT INTO schema_migrations VALUES('005_lab_visibility', :'visibility_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
INSERT INTO schema_migrations VALUES('006_work_submissions', :'submissions_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
INSERT INTO schema_migrations VALUES('007_statistics_indexes', :'statistics_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
INSERT INTO schema_migrations VALUES('008_account_access_tokens', :'access_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
INSERT INTO schema_migrations VALUES('009_catalog_imports', :'imports_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
INSERT INTO schema_migrations VALUES('010_interviewer_role', :'interviewer_checksum', (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT);
GRANT SELECT,INSERT,UPDATE,DELETE ON account_users,account_sessions,account_access_tokens,account_rate_limits,
  learning_lessons,learning_homework,interview_sessions,interview_history,live_rooms,live_room_limits,
  media_assets,media_jobs,media_renditions,
  learning_courses,learning_topics,learning_groups,learning_group_members,
  learning_group_enrollments,learning_group_assignments,lab_exercise_visibility,
  learning_submissions,learning_workflows,learning_review_events,
  catalog_import_packages,catalog_import_domains,catalog_import_exercises TO analyst_app;
GRANT SELECT ON schema_migrations TO analyst_app;
GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO analyst_app;
COMMIT;
SQL
