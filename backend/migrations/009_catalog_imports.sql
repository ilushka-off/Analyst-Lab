-- Immutable administrator packages. Archiving only changes new-work admission.
CREATE TABLE catalog_import_packages (
    package_id TEXT PRIMARY KEY,
    package_hash TEXT NOT NULL CHECK (length(package_hash)=64),
    package_json TEXT NOT NULL,
    version BIGINT NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 9007199254740991),
    archived BOOLEAN NOT NULL DEFAULT FALSE,
    domain_count INTEGER NOT NULL,
    exercise_count INTEGER NOT NULL,
    imported_by TEXT NOT NULL REFERENCES account_users(id),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE TABLE catalog_import_domains (
    domain_id TEXT PRIMARY KEY,
    package_id TEXT NOT NULL REFERENCES catalog_import_packages(package_id),
    definition_json TEXT NOT NULL
);
CREATE TABLE catalog_import_exercises (
    lab TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    exercise_id TEXT NOT NULL,
    package_id TEXT NOT NULL REFERENCES catalog_import_packages(package_id),
    definition_json TEXT NOT NULL,
    PRIMARY KEY (lab,domain_id,exercise_id)
);
CREATE INDEX catalog_import_exercises_package_idx ON catalog_import_exercises(package_id);
CREATE INDEX catalog_import_domains_package_idx ON catalog_import_domains(package_id);
