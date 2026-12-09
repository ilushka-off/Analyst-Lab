-- Additive learning structure. Existing lessons remain standalone; account IDs,
-- session credentials and interview snapshots are deliberately untouched.
CREATE TABLE learning_courses (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL REFERENCES account_users(id),
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    published BIGINT NOT NULL DEFAULT 0 CHECK (published IN (0,1)),
    archived BIGINT NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE INDEX learning_courses_owner_idx ON learning_courses(owner_id);
CREATE TABLE learning_topics (
    id TEXT PRIMARY KEY NOT NULL,
    course_id TEXT NOT NULL REFERENCES learning_courses(id),
    title TEXT NOT NULL,
    position BIGINT NOT NULL CHECK (position BETWEEN 0 AND 100000),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE INDEX learning_topics_course_idx ON learning_topics(course_id,position,id);
ALTER TABLE learning_lessons ADD COLUMN topic_id TEXT REFERENCES learning_topics(id);
CREATE INDEX learning_lessons_topic_idx ON learning_lessons(topic_id);
ALTER TABLE learning_homework ADD COLUMN archived BIGINT NOT NULL DEFAULT 0 CHECK (archived IN (0,1));
CREATE TABLE learning_groups (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL REFERENCES account_users(id),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    archived BIGINT NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE INDEX learning_groups_owner_idx ON learning_groups(owner_id);
CREATE TABLE learning_group_members (
    group_id TEXT NOT NULL REFERENCES learning_groups(id),
    user_id TEXT NOT NULL REFERENCES account_users(id),
    active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (group_id,user_id)
);
CREATE INDEX learning_group_members_user_idx ON learning_group_members(user_id,active,group_id);
CREATE TABLE learning_group_enrollments (
    group_id TEXT NOT NULL REFERENCES learning_groups(id),
    course_id TEXT NOT NULL REFERENCES learning_courses(id),
    active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (group_id,course_id)
);
CREATE INDEX learning_group_enrollments_course_idx ON learning_group_enrollments(course_id,active,group_id);
CREATE TABLE learning_group_assignments (
    group_id TEXT NOT NULL REFERENCES learning_groups(id),
    homework_id TEXT NOT NULL REFERENCES learning_homework(id),
    course_id TEXT NOT NULL REFERENCES learning_courses(id),
    active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (group_id,homework_id)
);
CREATE INDEX learning_group_assignments_homework_idx ON learning_group_assignments(homework_id,active,group_id);
