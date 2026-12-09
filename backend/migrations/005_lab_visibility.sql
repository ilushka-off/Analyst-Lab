-- Reversible curation only: immutable catalogue and existing assignment snapshots
-- remain intact. Missing rows mean visible, version zero.
CREATE TABLE lab_exercise_visibility (
    lab TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    exercise_id TEXT NOT NULL,
    hidden BOOLEAN NOT NULL DEFAULT FALSE,
    version BIGINT NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
    updated_by TEXT NOT NULL REFERENCES account_users(id),
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (lab,domain_id,exercise_id)
);
