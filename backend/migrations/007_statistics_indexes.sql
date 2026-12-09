-- Unicode search is query-scoped; the existing database locale is untouched.
DO $$
BEGIN
 IF current_setting('server_version_num')::integer < 180000
    OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_collation WHERE collname='pg_unicode_fast' AND collprovider='b')
    OR to_regprocedure('pg_catalog.casefold(text)') IS NULL THEN
  RAISE EXCEPTION 'AL-006 requires PostgreSQL 18 with the built-in pg_unicode_fast collation';
 END IF;
END;
$$;
-- Statistics reads existing evidence. No synthetic assignment dates or backfill.
CREATE INDEX interview_homework_teacher_created_idx
    ON interview_sessions(teacher_user_id,created_at,id) WHERE homework_id IS NOT NULL AND owner_user_id IS NOT NULL;
CREATE INDEX interview_homework_owner_created_idx
    ON interview_sessions(owner_user_id,created_at,id) WHERE homework_id IS NOT NULL;
CREATE INDEX learning_submissions_run_time_idx ON learning_submissions(run_id,submitted_at);
CREATE INDEX learning_review_accept_time_idx ON learning_review_events(run_id,created_at)
    WHERE kind='accepted';
CREATE INDEX learning_assignments_active_course_idx
    ON learning_group_assignments(course_id,group_id,homework_id) WHERE active=1;
