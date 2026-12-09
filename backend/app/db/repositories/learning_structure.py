"""Course, topic and group persistence. All values use psycopg parameters."""
from .base import BaseRepository
from .learning import STUDENT_COURSE_ACCESS
from app.db.models.learning import CourseRow, GroupRow, TopicRow


class LearningStructureRepository(BaseRepository):
    def courses(self, user) -> list[CourseRow]:
        return self.database.all("SELECT c.*,u.name AS owner_name FROM learning_courses c JOIN account_users u ON u.id=c.owner_id WHERE (%s='student' AND " + STUDENT_COURSE_ACCESS + ") OR %s='admin' OR (%s='teacher' AND c.owner_id=%s) ORDER BY c.archived,c.updated_at DESC,c.id LIMIT 200", (user['role'], user['id'], user['role'], user['role'], user['id']))

    def topics(self, user) -> list[TopicRow]:
        return self.database.all("SELECT t.* FROM learning_topics t JOIN learning_courses c ON c.id=t.course_id WHERE (%s='student' AND " + STUDENT_COURSE_ACCESS + ") OR %s='admin' OR (%s='teacher' AND c.owner_id=%s) ORDER BY t.course_id,t.position,t.id LIMIT 20000", (user['role'], user['id'], user['role'], user['role'], user['id']))

    def groups(self, user) -> list[GroupRow]:
        return self.database.all("SELECT g.*,u.name AS owner_name FROM learning_groups g JOIN account_users u ON u.id=g.owner_id WHERE (%s='student' AND g.archived=0 AND EXISTS (SELECT 1 FROM learning_group_members m WHERE m.group_id=g.id AND m.user_id=%s AND m.active=1)) OR %s='admin' OR (%s='teacher' AND g.owner_id=%s) ORDER BY g.archived,g.updated_at DESC,g.id LIMIT 200", (user['role'], user['id'], user['role'], user['role'], user['id']))

    def members(self, group_id):
        return self.database.all("SELECT m.user_id,u.email,u.name,m.active FROM learning_group_members m JOIN account_users u ON u.id=m.user_id WHERE m.group_id=%s ORDER BY u.email,u.id", (group_id,))

    def enrollments(self, group_id, student=False):
        return self.database.all("SELECT e.course_id,e.active FROM learning_group_enrollments e JOIN learning_courses c ON c.id=e.course_id WHERE e.group_id=%s AND (%s=FALSE OR (e.active=1 AND c.published=1 AND c.archived=0)) ORDER BY e.course_id", (group_id, student))

    def assignments(self, group_id, student=False):
        return self.database.all("""SELECT a.homework_id,a.course_id,a.active FROM learning_group_assignments a
            JOIN learning_courses c ON c.id=a.course_id JOIN learning_homework h ON h.id=a.homework_id
            JOIN learning_lessons l ON l.id=h.lesson_id LEFT JOIN learning_topics t ON t.id=l.topic_id
            WHERE a.group_id=%s AND (%s=FALSE OR (a.active=1 AND c.published=1 AND c.archived=0 AND h.archived=0
            AND l.published=1 AND t.course_id=a.course_id AND EXISTS (SELECT 1 FROM learning_group_enrollments e
            WHERE e.group_id=a.group_id AND e.course_id=a.course_id AND e.active=1))) ORDER BY a.homework_id""", (group_id, student))

    def course(self, identifier, *, lock=False) -> CourseRow | None:
        return self.database.first("SELECT c.*,u.name AS owner_name FROM learning_courses c JOIN account_users u ON u.id=c.owner_id WHERE c.id=%s" + (" FOR UPDATE OF c" if lock else ""), (identifier,))

    def topic(self, identifier, *, lock=False):
        return self.database.first("SELECT t.*,c.owner_id,c.archived AS course_archived FROM learning_topics t JOIN learning_courses c ON c.id=t.course_id WHERE t.id=%s" + (" FOR UPDATE OF t,c" if lock else ""), (identifier,))

    def group(self, identifier, *, lock=False) -> GroupRow | None:
        return self.database.first("SELECT g.*,u.name AS owner_name FROM learning_groups g JOIN account_users u ON u.id=g.owner_id WHERE g.id=%s" + (" FOR UPDATE OF g" if lock else ""), (identifier,))

    def owner_course_count(self, user_id):
        return self.database.first("SELECT COUNT(*) AS n FROM learning_courses WHERE owner_id=%s", (user_id,))['n']

    def owner_group_count(self, user_id):
        return self.database.first("SELECT COUNT(*) AS n FROM learning_groups WHERE owner_id=%s", (user_id,))['n']

    def course_topic_count(self, course_id):
        return self.database.first("SELECT COUNT(*) AS n FROM learning_topics WHERE course_id=%s", (course_id,))['n']

    def create_course(self, identifier, owner_id, value, stamp):
        return self.database.run("INSERT INTO learning_courses(id,owner_id,title,description,published,archived,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s)", (identifier, owner_id, value['title'], value['description'], int(value['published']), int(value['archived']), stamp, stamp))

    def update_course(self, identifier, value, stamp):
        return self.database.run("UPDATE learning_courses SET title=%s,description=%s,published=%s,archived=%s,updated_at=%s WHERE id=%s", (value['title'], value['description'], int(value['published']), int(value['archived']), stamp, identifier))

    def create_topic(self, identifier, value, stamp):
        return self.database.run("INSERT INTO learning_topics(id,course_id,title,position,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,%s)", (identifier, value['courseId'], value['title'], value['position'], stamp, stamp))

    def update_topic(self, identifier, value, stamp):
        return self.database.run("UPDATE learning_topics SET title=%s,position=%s,updated_at=%s WHERE id=%s", (value['title'], value['position'], stamp, identifier))

    def create_group(self, identifier, owner_id, value, stamp):
        return self.database.run("INSERT INTO learning_groups(id,owner_id,name,description,archived,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,%s,%s)", (identifier, owner_id, value['name'], value['description'], int(value['archived']), stamp, stamp))

    def update_group(self, identifier, value, stamp):
        return self.database.run("UPDATE learning_groups SET name=%s,description=%s,archived=%s,updated_at=%s WHERE id=%s", (value['name'], value['description'], int(value['archived']), stamp, identifier))

    def touch_group(self, group_id, stamp):
        return self.database.run("UPDATE learning_groups SET updated_at=%s WHERE id=%s", (stamp, group_id))

    def member_account(self, email):
        return self.database.first("SELECT id,email,name,role FROM account_users WHERE email=%s FOR SHARE", (email,))

    def member(self, group_id, user_id):
        return self.database.first("SELECT * FROM learning_group_members WHERE group_id=%s AND user_id=%s", (group_id, user_id))

    def enrollment(self, group_id, course_id):
        return self.database.first("SELECT * FROM learning_group_enrollments WHERE group_id=%s AND course_id=%s", (group_id, course_id))

    def assignment(self, group_id, homework_id):
        return self.database.first("SELECT * FROM learning_group_assignments WHERE group_id=%s AND homework_id=%s", (group_id, homework_id))

    def homework(self, homework_id):
        return self.database.first("SELECT h.id,h.archived,l.owner_id,t.course_id FROM learning_homework h JOIN learning_lessons l ON l.id=h.lesson_id LEFT JOIN learning_topics t ON t.id=l.topic_id WHERE h.id=%s FOR SHARE OF h,l", (homework_id,))

    def group_usage(self, group_id):
        return self.database.first("SELECT (SELECT COUNT(*) FROM learning_group_members WHERE group_id=%s) AS members,(SELECT COUNT(*) FROM learning_group_enrollments WHERE group_id=%s) AS enrollments,(SELECT COUNT(*) FROM learning_group_assignments WHERE group_id=%s) AS assignments", (group_id, group_id, group_id))

    def set_member(self, group_id, user_id, active, stamp):
        return self.database.run("INSERT INTO learning_group_members(group_id,user_id,active,created_at,updated_at) VALUES(%s,%s,%s,%s,%s) ON CONFLICT(group_id,user_id) DO UPDATE SET active=EXCLUDED.active,updated_at=EXCLUDED.updated_at", (group_id, user_id, int(active), stamp, stamp))

    def set_enrollment(self, group_id, course_id, active, stamp):
        return self.database.run("INSERT INTO learning_group_enrollments(group_id,course_id,active,created_at,updated_at) VALUES(%s,%s,%s,%s,%s) ON CONFLICT(group_id,course_id) DO UPDATE SET active=EXCLUDED.active,updated_at=EXCLUDED.updated_at", (group_id, course_id, int(active), stamp, stamp))

    def set_assignment(self, group_id, homework_id, course_id, active, stamp):
        return self.database.run("INSERT INTO learning_group_assignments(group_id,homework_id,course_id,active,created_at,updated_at) VALUES(%s,%s,%s,%s,%s,%s) ON CONFLICT(group_id,homework_id) DO UPDATE SET course_id=EXCLUDED.course_id,active=EXCLUDED.active,updated_at=EXCLUDED.updated_at", (group_id, homework_id, course_id, int(active), stamp, stamp))
