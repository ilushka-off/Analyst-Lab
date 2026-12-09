CREATE TABLE `live_room_limits` (
	`id` text PRIMARY KEY NOT NULL,
	`hits` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `live_room_limits_expiry_idx` ON `live_room_limits` (`expires_at`);--> statement-breakpoint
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
--> statement-breakpoint
CREATE INDEX `live_rooms_expiry_idx` ON `live_rooms` (`expires_at`);