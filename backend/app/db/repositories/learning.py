"""Lesson/homework persistence and the locks shared with media and interviews."""
from __future__ import annotations

from app.db.models.rows import LessonRow
from .base import BaseRepository
from .submissions import WORKFLOW_COLUMNS

# Listing work must never load/serialize large SQL or diagram artifacts.
PROGRESS_COLUMNS = """s.id,s.owner_user_id,s.teacher_user_id,s.homework_id,s.revision,s.updated_at,
    jsonb_build_object('title',s.config_json::jsonb->>'title','stages',jsonb_build_array(jsonb_build_object('lab',s.config_json::jsonb#>>'{stages,0,lab}')))::text AS config_json,
    jsonb_build_object('stages',(SELECT jsonb_object_agg(x.key,jsonb_build_object('startedAt',x.value->'startedAt','finishedAt',x.value->'finishedAt'))
    FROM jsonb_each(s.state_json::jsonb->'stages') x))::text AS state_json,""" + WORKFLOW_COLUMNS


# The alias is deliberately fixed: all consumers use a parameterized repository
# query, including original media, HLS manifests and individual video segments.
STUDENT_COURSE_ACCESS = """c.published=1 AND c.archived=0 AND EXISTS (
    SELECT 1 FROM learning_group_enrollments e
    JOIN learning_groups g ON g.id=e.group_id AND g.archived=0 AND g.owner_id=c.owner_id
    JOIN learning_group_members m ON m.group_id=g.id AND m.active=1
    WHERE e.course_id=c.id AND e.active=1 AND m.user_id=%s)"""
STUDENT_LESSON_ACCESS = """l.published=1 AND (l.topic_id IS NULL OR EXISTS (
    SELECT 1 FROM learning_topics t JOIN learning_courses c ON c.id=t.course_id
    WHERE t.id=l.topic_id AND c.owner_id=l.owner_id AND """ + STUDENT_COURSE_ACCESS + "))"


class LearningRepository(BaseRepository):
    def homework_for_lesson(self, lesson_id):
        return self.database.all("SELECT * FROM learning_homework WHERE lesson_id=%s AND archived=0 ORDER BY position", (lesson_id,))

    def student_runs_for_lesson(self, user_id, lesson_id):
        return self.database.all("SELECT " + PROGRESS_COLUMNS + " FROM interview_sessions s LEFT JOIN learning_workflows w ON w.run_id=s.id WHERE s.owner_user_id=%s AND s.homework_id IN (SELECT id FROM learning_homework WHERE lesson_id=%s)", (user_id, lesson_id))

    def read_only_snapshot(self):
        return self.database.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")

    def visible_lessons(self, user):
        return self.database.all("SELECT l.*,u.name AS owner_name,t.course_id FROM learning_lessons l JOIN account_users u ON u.id=l.owner_id LEFT JOIN learning_topics t ON t.id=l.topic_id WHERE (%s='student' AND " + STUDENT_LESSON_ACCESS + ") OR %s='admin' OR (%s='teacher' AND l.owner_id=%s) ORDER BY l.updated_at DESC,l.id LIMIT 200", (user["role"], user["id"], user["role"], user["role"], user["id"]))

    def accessible_lesson(self, lesson_id, user, *, write=False, lock=False):
        return self.database.first("SELECT l.* FROM learning_lessons l WHERE l.id=%s AND (%s='admin' OR (%s='teacher' AND l.owner_id=%s) OR (%s=FALSE AND %s='student' AND " + STUDENT_LESSON_ACCESS + "))" + (" FOR SHARE OF l" if lock else ""), (lesson_id, user["role"], user["role"], user["id"], write, user["role"], user["id"]))

    def can_start_homework(self, homework_id, user_id):
        return bool(self.database.first("""SELECT h.id FROM learning_homework h JOIN learning_lessons l ON l.id=h.lesson_id
            LEFT JOIN learning_topics topic ON topic.id=l.topic_id WHERE h.id=%s AND h.archived=0 AND """ + STUDENT_LESSON_ACCESS + """ AND (l.topic_id IS NULL OR EXISTS (
                SELECT 1 FROM learning_group_assignments a
                JOIN learning_groups g ON g.id=a.group_id AND g.archived=0 AND g.owner_id=l.owner_id
                JOIN learning_group_enrollments e ON e.group_id=g.id AND e.course_id=topic.course_id AND e.active=1
                JOIN learning_group_members m ON m.group_id=g.id AND m.user_id=%s AND m.active=1
                WHERE a.homework_id=h.id AND a.course_id=topic.course_id AND a.active=1))""", (homework_id, user_id, user_id)))

    def homework_runs(self, user_id):
        return self.database.all("SELECT " + PROGRESS_COLUMNS + ",h.title AS homework_title,l.title AS lesson_title FROM interview_sessions s LEFT JOIN learning_workflows w ON w.run_id=s.id JOIN learning_homework h ON h.id=s.homework_id JOIN learning_lessons l ON l.id=h.lesson_id WHERE s.owner_user_id=%s ORDER BY s.updated_at DESC LIMIT 500", (user_id,))

    def lock_access(self, *, shared=False):
        statement = "SELECT pg_advisory_xact_lock_shared(hashtextextended(%s,0))" if shared else "SELECT pg_advisory_xact_lock(hashtextextended(%s,0))"
        return self.database.execute(statement, ("analyst:learning-access",))

    def practice_runs(self, user_id):
        return self.database.all("SELECT " + PROGRESS_COLUMNS + " FROM interview_sessions s LEFT JOIN learning_workflows w ON w.run_id=s.id WHERE s.owner_user_id=%s AND s.homework_id IS NULL ORDER BY s.updated_at DESC LIMIT 200", (user_id,))

    def submitted_runs(self, role, user_id):
        return self.database.all("SELECT " + PROGRESS_COLUMNS + ",u.name AS student_name,u.email AS student_email,h.title AS homework_title,l.title AS lesson_title FROM interview_sessions s LEFT JOIN learning_workflows w ON w.run_id=s.id JOIN account_users u ON u.id=s.owner_user_id JOIN learning_homework h ON h.id=s.homework_id JOIN learning_lessons l ON l.id=h.lesson_id WHERE %s='admin' OR s.teacher_user_id=%s ORDER BY s.updated_at DESC LIMIT 500", (role, user_id))

    def review_queue(self, role, user_id, status, limit, offset):
        return self.database.all("SELECT " + PROGRESS_COLUMNS + ",u.name AS student_name,u.email AS student_email,h.title AS homework_title,l.title AS lesson_title FROM interview_sessions s LEFT JOIN learning_workflows w ON w.run_id=s.id JOIN account_users u ON u.id=s.owner_user_id JOIN learning_homework h ON h.id=s.homework_id JOIN learning_lessons l ON l.id=h.lesson_id WHERE (%s='admin' OR s.teacher_user_id=%s) AND (%s='all' OR COALESCE(w.status,'draft')=%s) ORDER BY s.updated_at DESC,s.id LIMIT %s OFFSET %s", (role,user_id,status,status,limit,offset))

    def lock_owner(self, user_id):
        return self.database.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", ("analyst:lesson-owner:" + user_id,))

    def lock_lesson(self, lesson_id):
        return self.database.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,0))", ("analyst:lesson:" + lesson_id,))

    def lesson_for_update(self, lesson_id) -> LessonRow | None:
        return self.database.first("SELECT * FROM learning_lessons WHERE id=%s FOR UPDATE", (lesson_id,))

    def owner_lesson_count(self, user_id):
        return self.database.first("SELECT COUNT(*) AS count FROM learning_lessons WHERE owner_id=%s", (user_id,))["count"]

    def homework_ids_for_update(self, lesson_id):
        return self.database.all("SELECT id,lab,domain_id,exercise_id,archived FROM learning_homework WHERE lesson_id=%s FOR UPDATE", (lesson_id,))

    def homework_parent(self, homework_id):
        return self.database.first("SELECT lesson_id FROM learning_homework WHERE id=%s", (homework_id,))

    def homework_has_runs(self, homework_id):
        return bool(self.database.first("SELECT id FROM interview_sessions WHERE homework_id=%s LIMIT 1", (homework_id,)))

    def update_lesson(self, lesson_id, lesson, stamp, mutation):
        return self.database.run("UPDATE learning_lessons SET title=%s,body=%s,video_url=%s,published=%s,updated_at=%s,last_mutation_id=%s,topic_id=%s WHERE id=%s", (lesson["title"], lesson["body"], lesson["videoUrl"], int(lesson["published"]), stamp, mutation, lesson["topicId"], lesson_id))

    def create_lesson(self, lesson_id, owner_id, lesson, stamp, mutation):
        return self.database.run("INSERT INTO learning_lessons(id,owner_id,title,body,video_url,published,created_at,updated_at,last_mutation_id,topic_id) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)", (lesson_id, owner_id, lesson["title"], lesson["body"], lesson["videoUrl"], int(lesson["published"]), stamp, stamp, mutation, lesson["topicId"]))

    def delete_homework(self, homework_id, lesson_id):
        return self.database.run("UPDATE learning_homework SET archived=1 WHERE id=%s AND lesson_id=%s", (homework_id, lesson_id))

    def upsert_homework(self, item, lesson_id, position, stamp):
        return self.database.run("INSERT INTO learning_homework(id,lesson_id,title,description,lab,domain_id,level,minutes,exercise_id,position,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT(id) DO UPDATE SET title=EXCLUDED.title,description=EXCLUDED.description,lab=EXCLUDED.lab,domain_id=EXCLUDED.domain_id,level=EXCLUDED.level,minutes=EXCLUDED.minutes,exercise_id=EXCLUDED.exercise_id,position=EXCLUDED.position,updated_at=EXCLUDED.updated_at,archived=0 WHERE learning_homework.lesson_id=EXCLUDED.lesson_id", (item["id"], lesson_id, item["title"], item["description"], item["lab"], item["domainId"], item["level"], item["minutes"], item.get("exerciseId"), position, stamp, stamp))

    def lesson_with_owner(self, lesson_id):
        return self.database.first("SELECT l.*,u.name AS owner_name,t.course_id FROM learning_lessons l JOIN account_users u ON u.id=l.owner_id LEFT JOIN learning_topics t ON t.id=l.topic_id WHERE l.id=%s", (lesson_id,))

    def homework_run(self, user_id, homework_id):
        return self.database.first("SELECT id FROM interview_sessions WHERE owner_user_id=%s AND homework_id=%s", (user_id, homework_id))

    def published_homework_for_share(self, homework_id):
        return self.database.first("SELECT h.*,l.owner_id,l.published FROM learning_homework h JOIN learning_lessons l ON l.id=h.lesson_id WHERE h.id=%s AND h.archived=0 FOR SHARE OF l,h", (homework_id,))

    def practice_run(self, user_id, practice_key):
        return self.database.first("SELECT id FROM interview_sessions WHERE owner_user_id=%s AND practice_key=%s", (user_id, practice_key))

    def claim_interview(self, interview_id, user_id, token_hash, now):
        return self.database.run("UPDATE interview_sessions SET owner_user_id=%s,updated_at=%s,revision=revision+1 WHERE id=%s AND owner_user_id IS NULL AND candidate_hash=%s AND expires_at>%s", (user_id, now, interview_id, token_hash, now))
