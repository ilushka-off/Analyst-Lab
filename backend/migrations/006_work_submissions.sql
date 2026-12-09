-- No backfill: existing answers, timers, assessment and history remain unchanged.
CREATE TABLE learning_submissions (
    id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL REFERENCES interview_sessions(id),
    number BIGINT NOT NULL CHECK (number BETWEEN 1 AND 100),
    submitted_by TEXT NOT NULL REFERENCES account_users(id),
    submitted_at BIGINT NOT NULL,
    run_revision BIGINT NOT NULL CHECK (run_revision >= 0),
    comment TEXT NOT NULL DEFAULT '',
    config_json TEXT NOT NULL,
    state_json TEXT NOT NULL,
    assessment_json TEXT NOT NULL,
    UNIQUE(run_id, number),
    UNIQUE(run_id, id)
);
CREATE TABLE learning_workflows (
    run_id TEXT PRIMARY KEY NOT NULL REFERENCES interview_sessions(id),
    status TEXT NOT NULL CHECK (status IN ('draft','submitted','changes_requested','accepted')),
    version BIGINT NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    latest_submission_id TEXT,
    submission_count BIGINT NOT NULL CHECK (submission_count BETWEEN 1 AND 100),
    updated_at BIGINT NOT NULL,
    FOREIGN KEY(run_id,latest_submission_id) REFERENCES learning_submissions(run_id,id)
);
CREATE TABLE learning_review_events (
    id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('submitted','comment','changes_requested','accepted')),
    text TEXT NOT NULL DEFAULT '',
    author_id TEXT NOT NULL REFERENCES account_users(id),
    author_name TEXT NOT NULL,
    author_role TEXT NOT NULL CHECK (author_role IN ('student','teacher','admin')),
    mutation_id TEXT NOT NULL,
    signature TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    UNIQUE(run_id,mutation_id),
    FOREIGN KEY(run_id,submission_id) REFERENCES learning_submissions(run_id,id)
);
CREATE INDEX learning_review_events_work_idx ON learning_review_events(run_id,created_at,id);
CREATE INDEX learning_workflows_status_idx ON learning_workflows(status,updated_at,run_id);
-- Defence in depth: submitted evidence and public review history are append-only,
-- including when the runtime account accidentally issues UPDATE/DELETE.
CREATE FUNCTION immutable_learning_evidence() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Submitted evidence and review history are immutable';
END;
$$;
CREATE TRIGGER immutable_submission BEFORE UPDATE OR DELETE ON learning_submissions
FOR EACH ROW EXECUTE FUNCTION immutable_learning_evidence();
CREATE TRIGGER immutable_review_event BEFORE UPDATE OR DELETE ON learning_review_events
FOR EACH ROW EXECUTE FUNCTION immutable_learning_evidence();
