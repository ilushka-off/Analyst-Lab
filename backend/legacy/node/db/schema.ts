import { sqliteTable, text, integer, index, uniqueIndex, check } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const liveRooms = sqliteTable('live_rooms', {
  id: text('id').primaryKey(),
  lab: text('lab').notNull(),
  taskJson: text('task_json').notNull(),
  stateJson: text('state_json'),
  candidateHash: text('candidate_hash').notNull(),
  observerHash: text('observer_hash').notNull(),
  revision: integer('revision').notNull().default(0),
  lastMutationId: text('last_mutation_id'),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  candidateSeenAt: integer('candidate_seen_at'),
  observerSeenAt: integer('observer_seen_at'),
}, table => [index('live_rooms_expiry_idx').on(table.expiresAt)]);

export const liveRoomLimits = sqliteTable('live_room_limits', {
  id: text('id').primaryKey(),
  hits: integer('hits').notNull().default(0),
  expiresAt: integer('expires_at').notNull(),
}, table => [index('live_room_limits_expiry_idx').on(table.expiresAt)]);

export const interviewSessions = sqliteTable('interview_sessions', {
  id: text('id').primaryKey(),
  configJson: text('config_json').notNull(),
  stateJson: text('state_json').notNull(),
  assessmentJson: text('assessment_json').notNull().default('{}'),
  mutationLogJson: text('mutation_log_json').notNull().default('[]'),
  candidateHash: text('candidate_hash').notNull(),
  observerHash: text('observer_hash').notNull(),
  revision: integer('revision').notNull().default(0),
  lastMutationId: text('last_mutation_id'),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  reportExpiresAt: integer('report_expires_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  candidateSeenAt: integer('candidate_seen_at'),
  observerSeenAt: integer('observer_seen_at'),
  ownerUserId: text('owner_user_id').references(() => accountUsers.id),
  teacherUserId: text('teacher_user_id').references(() => accountUsers.id),
  homeworkId: text('homework_id').references(() => learningHomework.id),
  practiceKey: text('practice_key'),
}, table => [index('interview_sessions_expiry_idx').on(table.reportExpiresAt), uniqueIndex('interview_account_homework_idx').on(table.ownerUserId, table.homeworkId), uniqueIndex('interview_account_practice_idx').on(table.ownerUserId, table.practiceKey), index('interview_teacher_idx').on(table.teacherUserId, table.updatedAt)]);

export const interviewHistory = sqliteTable('interview_history', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  stageId: text('stage_id').notNull(),
  attempt: integer('attempt').notNull(),
  reason: text('reason').notNull(),
  snapshotJson: text('snapshot_json').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, table => [index('interview_history_session_idx').on(table.sessionId, table.createdAt), index('interview_history_expiry_idx').on(table.expiresAt)]);

export const accountUsers = sqliteTable('account_users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name').notNull(),
  role: text('role', { enum: ['student', 'teacher', 'admin'] }).notNull().default('student'),
  authVersion: integer('auth_version').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, table => [index('account_users_role_idx').on(table.role), check('account_users_role_check', sql`${table.role} IN ('student','teacher','admin')`)]);

export const accountSessions = sqliteTable('account_sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => accountUsers.id, { onDelete: 'cascade' }),
  userVersion: integer('user_version').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, table => [index('account_sessions_user_idx').on(table.userId), index('account_sessions_expiry_idx').on(table.expiresAt)]);

export const accountRateLimits = sqliteTable('account_rate_limits', {
  id: text('id').primaryKey(),
  hits: integer('hits').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, table => [index('account_rate_limits_expiry_idx').on(table.expiresAt)]);

export const learningLessons = sqliteTable('learning_lessons', {
  id: text('id').primaryKey(), ownerId: text('owner_id').notNull().references(() => accountUsers.id),
  title: text('title').notNull(), body: text('body').notNull(), videoUrl: text('video_url').notNull().default(''), published: integer('published').notNull().default(0),
  createdAt: integer('created_at').notNull(), updatedAt: integer('updated_at').notNull(), lastMutationId: text('last_mutation_id'),
}, table => [index('learning_lessons_owner_idx').on(table.ownerId)]);

export const learningHomework = sqliteTable('learning_homework', {
  id: text('id').primaryKey(), lessonId: text('lesson_id').notNull().references(() => learningLessons.id),
  title: text('title').notNull(), description: text('description').notNull(), lab: text('lab').notNull(), domainId: text('domain_id').notNull(), level: text('level').notNull(),
  minutes: integer('minutes').notNull(), exerciseId: text('exercise_id'), position: integer('position').notNull(),
  createdAt: integer('created_at').notNull(), updatedAt: integer('updated_at').notNull(),
}, table => [index('learning_homework_lesson_idx').on(table.lessonId, table.position)]);
