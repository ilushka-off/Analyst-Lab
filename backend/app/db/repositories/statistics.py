"""Read-only, scoped set queries. One row means one (student, homework)."""
from .base import BaseRepository


# Never reconstruct historic membership from overwritten relationship timestamps.
# Group context is the currently available explicit assignment, not a past claim.
POPULATION = r"""
WITH active_paths AS MATERIALIZED (
 SELECT DISTINCT m.user_id AS student_id,h.id AS homework_id,l.owner_id AS teacher_id,g.id AS group_id,g.name AS group_name
 FROM learning_group_assignments a
 JOIN learning_groups g ON g.id=a.group_id AND g.archived=0
 JOIN learning_group_members m ON m.group_id=g.id AND m.active=1
 JOIN account_users u ON u.id=m.user_id AND u.role='student'
 JOIN learning_group_enrollments e ON e.group_id=g.id AND e.course_id=a.course_id AND e.active=1
 JOIN learning_courses c ON c.id=a.course_id AND c.published=1 AND c.archived=0 AND c.owner_id=g.owner_id
 JOIN learning_homework h ON h.id=a.homework_id AND h.archived=0
 JOIN learning_lessons l ON l.id=h.lesson_id AND l.published=1 AND l.owner_id=g.owner_id
 JOIN learning_topics t ON t.id=l.topic_id AND t.course_id=c.id
 WHERE a.active=1 AND (%(role)s='admin' OR (%(role)s='teacher' AND l.owner_id=%(actor)s) OR (%(role)s='student' AND m.user_id=%(actor)s))
), available AS MATERIALIZED (
 SELECT student_id,homework_id,teacher_id,jsonb_agg(jsonb_build_object('id',group_id,'name',group_name) ORDER BY group_name,group_id) AS groups
 FROM active_paths GROUP BY student_id,homework_id,teacher_id
), saved AS MATERIALIZED (
 SELECT s.* FROM interview_sessions s WHERE s.owner_user_id IS NOT NULL AND s.homework_id IS NOT NULL
 AND (%(role)s='admin' OR (%(role)s='teacher' AND s.teacher_user_id=%(actor)s) OR (%(role)s='student' AND s.owner_user_id=%(actor)s))
), submission_facts AS MATERIALIZED (
 SELECT x.run_id,COUNT(*)::bigint AS attempts,MAX(x.submitted_at) AS submitted_at
 FROM learning_submissions x JOIN saved s ON s.id=x.run_id GROUP BY x.run_id
), acceptance_facts AS MATERIALIZED (
 SELECT e.run_id,MAX(e.created_at) AS accepted_at FROM learning_review_events e JOIN saved s ON s.id=e.run_id
 WHERE e.kind='accepted' GROUP BY e.run_id
), population AS MATERIALIZED (
 SELECT COALESCE(s.owner_user_id,a.student_id) AS student_id,COALESCE(s.homework_id,a.homework_id) AS homework_id,
        u.name AS student_name,u.email AS student_email,h.title AS homework_title,l.id AS lesson_id,l.title AS lesson_title,
        c.id AS course_id,c.title AS course_title,t.id AS topic_id,t.title AS topic_title,
        s.id AS work_id,s.created_at AS opened_at,COALESCE(a.groups,'[]'::jsonb) AS groups,
        a.student_id IS NOT NULL AS currently_assigned,
        CASE WHEN s.id IS NULL THEN h.lab ELSE s.config_json::jsonb#>>'{stages,0,lab}' END AS lab,
        CASE WHEN s.id IS NULL THEN h.level ELSE s.config_json::jsonb#>>'{stages,0,level}' END AS grade,
        CASE WHEN s.id IS NULL THEN h.domain_id ELSE s.config_json::jsonb->>'domainId' END AS domain_id,
        (COALESCE((s.state_json::jsonb->>'everStarted')::boolean,FALSE) OR COALESCE(f.started,FALSE) OR COALESCE(x.attempts,0)>0) AS started,
        f.started_at,f.finished,COALESCE(x.attempts,0)::bigint AS attempts,x.submitted_at,z.accepted_at,
        CASE WHEN w.status IN ('submitted','changes_requested','accepted') THEN w.status
             WHEN COALESCE(f.finished,FALSE) THEN 'completed'
             WHEN COALESCE((s.state_json::jsonb->>'everStarted')::boolean,FALSE) OR COALESCE(f.started,FALSE) THEN 'in_progress'
             ELSE 'assigned' END AS status
 FROM saved s FULL OUTER JOIN available a ON a.student_id=s.owner_user_id AND a.homework_id=s.homework_id
 JOIN account_users u ON u.id=COALESCE(s.owner_user_id,a.student_id)
 JOIN learning_homework h ON h.id=COALESCE(s.homework_id,a.homework_id)
 JOIN learning_lessons l ON l.id=h.lesson_id
 LEFT JOIN learning_topics t ON t.id=l.topic_id
 LEFT JOIN learning_courses c ON c.id=t.course_id
 LEFT JOIN learning_workflows w ON w.run_id=s.id
 LEFT JOIN submission_facts x ON x.run_id=s.id
 LEFT JOIN acceptance_facts z ON z.run_id=s.id
 LEFT JOIN LATERAL (
    SELECT bool_or(v.value->>'startedAt' IS NOT NULL) AS started,
           bool_and(v.value->>'finishedAt' IS NOT NULL) AND COUNT(*)>0 AS finished,
           MIN((v.value->>'startedAt')::bigint) AS started_at
    FROM jsonb_each(COALESCE(s.state_json::jsonb->'stages','{}'::jsonb)) v
 ) f ON TRUE
), selected AS MATERIALIZED (
 SELECT * FROM population p
 WHERE (%(studentId)s::text IS NULL OR p.student_id=%(studentId)s)
   AND (%(groupId)s::text IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements(p.groups) g WHERE g->>'id'=%(groupId)s))
   AND (%(courseId)s::text IS NULL OR p.course_id=%(courseId)s)
   AND (%(topicId)s::text IS NULL OR p.topic_id=%(topicId)s)
   AND (%(lab)s::text IS NULL OR p.lab=%(lab)s)
   AND (%(grade)s::text IS NULL OR p.grade=%(grade)s)
   AND (%(domainId)s::text IS NULL OR p.domain_id=%(domainId)s)
   AND (%(status)s::text IS NULL OR p.status=%(status)s)
   AND (%(search)s::text IS NULL OR position(pg_catalog.casefold((%(search)s) COLLATE pg_catalog."pg_unicode_fast")
        in pg_catalog.casefold((p.student_name||' '||p.student_email) COLLATE pg_catalog."pg_unicode_fast"))>0)
), filtered AS MATERIALIZED (
 SELECT * FROM selected p
 WHERE (%(fromAt)s::bigint IS NULL OR p.opened_at>=%(fromAt)s)
   AND (%(toAt)s::bigint IS NULL OR p.opened_at<%(toAt)s)
   AND (NOT %(hasPeriod)s OR p.opened_at IS NOT NULL)
)
"""

METRICS = """COUNT(*)::bigint AS assigned,COUNT(DISTINCT student_id)::bigint AS students,COUNT(*) FILTER(WHERE work_id IS NOT NULL)::bigint AS opened,
 COUNT(*) FILTER(WHERE started)::bigint AS started,
 COUNT(*) FILTER(WHERE attempts>0)::bigint AS ever_submitted,
 COUNT(*) FILTER(WHERE status='submitted')::bigint AS pending_review,
 COUNT(*) FILTER(WHERE status='changes_requested')::bigint AS changes_requested,
 COUNT(*) FILTER(WHERE status='accepted')::bigint AS accepted,
 COALESCE(SUM(attempts),0)::bigint AS submission_attempts,
 COUNT(*) FILTER(WHERE status='completed')::bigint AS completed_without_submission"""

GROUPS = {
 'student': ("student_id", "student_name", "NULL::text"),
 'course': ("COALESCE(course_id,'none')", "COALESCE(course_title,'Без курса')", "NULL::text"),
 'topic': ("COALESCE(topic_id,'none')", "COALESCE(topic_title,'Без темы')", "NULL::text"),
 'lab': ("lab", "lab", "NULL::text"),
 'grade': ("grade", "grade", "NULL::text"),
 'domain': ("domain_id", "domain_id", "NULL::text"),
 'status': ("status", "status", "NULL::text"),
 'group': ("g->>'id'", "g->>'name'", "NULL::text"),
}


class StatisticsRepository(BaseRepository):
    def snapshot(self):
        self.database.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')

    def report(self, params, group_by):
        key,label,_ = GROUPS[group_by]
        if group_by=='group':
            source="filtered p CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN p.groups='[]'::jsonb THEN '[{\"id\":\"none\",\"name\":\"Без текущей группы\"}]'::jsonb ELSE p.groups END) g"
            group_filter="WHERE (%(groupId)s::text IS NULL OR g->>'id'=%(groupId)s)"
        else:
            source='filtered';group_filter=''
        query=POPULATION+f""", grouped AS (
 SELECT {key} AS key,{label} AS label,{METRICS} FROM {source} {group_filter} GROUP BY {key},{label}
), page AS (SELECT * FROM grouped ORDER BY lower(label),key LIMIT %(limit)s OFFSET %(offset)s)
SELECT (SELECT to_jsonb(t) FROM (SELECT {METRICS} FROM filtered) t) AS totals,
       COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY lower(label),key) FROM page),'[]'::jsonb) AS rows,
       (SELECT COUNT(*) FROM grouped)::bigint AS total_rows,
       (SELECT COUNT(*) FROM selected WHERE work_id IS NULL)::bigint AS undated_assigned_count
"""
        return self.database.first(query,params)

    def detail(self,params):
        query=POPULATION+f""", page AS (
 SELECT student_id,homework_id,homework_title,lesson_id,lesson_title,course_id,course_title,topic_id,topic_title,
        work_id,opened_at,groups,currently_assigned,lab,grade,domain_id,started,started_at,status,attempts,submitted_at,accepted_at
 FROM filtered ORDER BY opened_at DESC NULLS LAST,homework_id,student_id LIMIT %(limit)s OFFSET %(offset)s)
SELECT (SELECT to_jsonb(t) FROM (SELECT {METRICS} FROM filtered) t) AS totals,
 COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY opened_at DESC NULLS LAST,homework_id,student_id) FROM page),'[]'::jsonb) AS works,
 (SELECT COUNT(*) FROM filtered)::bigint AS total_rows,
 (SELECT COUNT(*) FROM selected WHERE work_id IS NULL)::bigint AS undated_assigned_count,
 (SELECT jsonb_build_object('id',student_id,'name',student_name,'email',student_email) FROM population WHERE student_id=%(studentId)s LIMIT 1) AS student
"""
        return self.database.first(query,params)

    def options(self,params):
        # Choices come from the same authorized population, never global users.
        query=POPULATION+"""SELECT
 COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY lower(title),id) FROM (SELECT DISTINCT course_id AS id,course_title AS title FROM population WHERE course_id IS NOT NULL AND (%(search)s::text IS NULL OR position(pg_catalog.casefold((%(search)s) COLLATE pg_catalog."pg_unicode_fast") in pg_catalog.casefold((course_title) COLLATE pg_catalog."pg_unicode_fast"))>0) ORDER BY title,id LIMIT 201) x),'[]'::jsonb) AS courses,
 COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY lower(title),id) FROM (SELECT DISTINCT topic_id AS id,topic_title AS title FROM population WHERE topic_id IS NOT NULL AND course_id=%(courseId)s AND (%(search)s::text IS NULL OR position(pg_catalog.casefold((%(search)s) COLLATE pg_catalog."pg_unicode_fast") in pg_catalog.casefold((topic_title) COLLATE pg_catalog."pg_unicode_fast"))>0) ORDER BY title,id LIMIT 201) x),'[]'::jsonb) AS topics,
 COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY lower(title),id) FROM (SELECT DISTINCT g->>'id' AS id,g->>'name' AS title FROM population p CROSS JOIN LATERAL jsonb_array_elements(p.groups) g WHERE %(search)s::text IS NULL OR position(pg_catalog.casefold((%(search)s) COLLATE pg_catalog."pg_unicode_fast") in pg_catalog.casefold((g->>'name') COLLATE pg_catalog."pg_unicode_fast"))>0 ORDER BY title,id LIMIT 201) x),'[]'::jsonb) AS groups,
 COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY lower(title),id) FROM (SELECT DISTINCT student_id AS id,student_name AS title,student_email AS email FROM population WHERE %(search)s::text IS NULL OR position(pg_catalog.casefold((%(search)s) COLLATE pg_catalog."pg_unicode_fast") in pg_catalog.casefold((student_name||' '||student_email) COLLATE pg_catalog."pg_unicode_fast"))>0 ORDER BY title,id LIMIT 201) x),'[]'::jsonb) AS students
"""
        return self.database.first(query,params)
