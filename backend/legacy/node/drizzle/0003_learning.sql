CREATE TABLE learning_lessons (
 id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL REFERENCES account_users(id),
 title TEXT NOT NULL, body TEXT NOT NULL, video_url TEXT NOT NULL DEFAULT '', published INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_mutation_id TEXT
);
--> statement-breakpoint
CREATE INDEX learning_lessons_owner_idx ON learning_lessons(owner_id);
--> statement-breakpoint
CREATE TABLE learning_homework (
 id TEXT PRIMARY KEY NOT NULL, lesson_id TEXT NOT NULL REFERENCES learning_lessons(id),
 title TEXT NOT NULL, description TEXT NOT NULL, lab TEXT NOT NULL, domain_id TEXT NOT NULL,
 level TEXT NOT NULL, minutes INTEGER NOT NULL, exercise_id TEXT, position INTEGER NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX learning_homework_lesson_idx ON learning_homework(lesson_id,position);
--> statement-breakpoint
ALTER TABLE interview_sessions ADD COLUMN owner_user_id TEXT REFERENCES account_users(id);
--> statement-breakpoint
ALTER TABLE interview_sessions ADD COLUMN teacher_user_id TEXT REFERENCES account_users(id);
--> statement-breakpoint
ALTER TABLE interview_sessions ADD COLUMN homework_id TEXT REFERENCES learning_homework(id);
--> statement-breakpoint
ALTER TABLE interview_sessions ADD COLUMN practice_key TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX interview_account_homework_idx ON interview_sessions(owner_user_id,homework_id);
--> statement-breakpoint
CREATE UNIQUE INDEX interview_account_practice_idx ON interview_sessions(owner_user_id,practice_key);
--> statement-breakpoint
CREATE INDEX interview_teacher_idx ON interview_sessions(teacher_user_id,updated_at);
--> statement-breakpoint
