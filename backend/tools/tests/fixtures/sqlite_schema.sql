-- Frozen SQLite schema before the PostgreSQL migration; test fixture only.

-- Source: 0000_thin_legion.sql
CREATE TABLE `live_room_limits` (
	`id` text PRIMARY KEY NOT NULL,
	`hits` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL
);

CREATE INDEX `live_room_limits_expiry_idx` ON `live_room_limits` (`expires_at`);
CREATE TABLE `live_rooms` (
	`id` text PRIMARY KEY NOT NULL,
	`lab` text NOT NULL,
	`task_json` text NOT NULL,
	`state_json` text,
	`candidate_hash` text NOT NULL,
	`observer_hash` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`last_mutation_id` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`candidate_seen_at` integer,
	`observer_seen_at` integer
);

CREATE INDEX `live_rooms_expiry_idx` ON `live_rooms` (`expires_at`);
-- Source: 0001_first_thunderbolt.sql
CREATE TABLE `interview_history` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`stage_id` text NOT NULL,
	`attempt` integer NOT NULL,
	`reason` text NOT NULL,
	`snapshot_json` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);

CREATE INDEX `interview_history_session_idx` ON `interview_history` (`session_id`,`created_at`);
CREATE INDEX `interview_history_expiry_idx` ON `interview_history` (`expires_at`);
CREATE TABLE `interview_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`config_json` text NOT NULL,
	`state_json` text NOT NULL,
	`assessment_json` text DEFAULT '{}' NOT NULL,
	`mutation_log_json` text DEFAULT '[]' NOT NULL,
	`candidate_hash` text NOT NULL,
	`observer_hash` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`last_mutation_id` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`report_expires_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`candidate_seen_at` integer,
	`observer_seen_at` integer
);

CREATE INDEX `interview_sessions_expiry_idx` ON `interview_sessions` (`report_expires_at`);
-- Source: 0002_accounts.sql
CREATE TABLE account_users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'student',
  auth_version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CONSTRAINT account_users_role_check CHECK (role IN ('student','teacher','admin'))
);

CREATE UNIQUE INDEX account_users_email_unique ON account_users(email);

CREATE INDEX account_users_role_idx ON account_users(role);

CREATE TABLE account_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
  user_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX account_sessions_user_idx ON account_sessions(user_id);

CREATE INDEX account_sessions_expiry_idx ON account_sessions(expires_at);

CREATE TABLE account_rate_limits (
  id TEXT PRIMARY KEY NOT NULL,
  hits INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX account_rate_limits_expiry_idx ON account_rate_limits(expires_at);


-- Source: 0003_learning.sql
CREATE TABLE learning_lessons (
 id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES account_users(id),
 title TEXT NOT NULL, body TEXT NOT NULL, video_url TEXT NOT NULL DEFAULT '', published INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_mutation_id TEXT
);

CREATE INDEX learning_lessons_owner_idx ON learning_lessons(owner_id);

CREATE TABLE learning_homework (
 id TEXT PRIMARY KEY NOT NULL, lesson_id TEXT NOT NULL REFERENCES learning_lessons(id),
 title TEXT NOT NULL, description TEXT NOT NULL, lab TEXT NOT NULL, domain_id TEXT NOT NULL,
 level TEXT NOT NULL, minutes INTEGER NOT NULL, exercise_id TEXT, position INTEGER NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

CREATE INDEX learning_homework_lesson_idx ON learning_homework(lesson_id,position);

ALTER TABLE interview_sessions ADD COLUMN owner_user_id TEXT REFERENCES account_users(id);

ALTER TABLE interview_sessions ADD COLUMN teacher_user_id TEXT REFERENCES account_users(id);

ALTER TABLE interview_sessions ADD COLUMN homework_id TEXT REFERENCES learning_homework(id);

ALTER TABLE interview_sessions ADD COLUMN practice_key TEXT;

CREATE UNIQUE INDEX interview_account_homework_idx ON interview_sessions(owner_user_id,homework_id);

CREATE UNIQUE INDEX interview_account_practice_idx ON interview_sessions(owner_user_id,practice_key);

CREATE INDEX interview_teacher_idx ON interview_sessions(teacher_user_id,updated_at);

