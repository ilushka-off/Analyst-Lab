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
--> statement-breakpoint
CREATE INDEX `interview_history_session_idx` ON `interview_history` (`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `interview_history_expiry_idx` ON `interview_history` (`expires_at`);--> statement-breakpoint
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
--> statement-breakpoint
CREATE INDEX `interview_sessions_expiry_idx` ON `interview_sessions` (`report_expires_at`);