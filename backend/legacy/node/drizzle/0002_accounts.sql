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
--> statement-breakpoint
CREATE UNIQUE INDEX account_users_email_unique ON account_users(email);
--> statement-breakpoint
CREATE INDEX account_users_role_idx ON account_users(role);
--> statement-breakpoint
CREATE TABLE account_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES account_users(id) ON DELETE CASCADE,
  user_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX account_sessions_user_idx ON account_sessions(user_id);
--> statement-breakpoint
CREATE INDEX account_sessions_expiry_idx ON account_sessions(expires_at);
--> statement-breakpoint
CREATE TABLE account_rate_limits (
  id TEXT PRIMARY KEY NOT NULL,
  hits INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX account_rate_limits_expiry_idx ON account_rate_limits(expires_at);
--> statement-breakpoint
