-- Interviewers conduct only their own guest sessions and personal practice.
-- Historical invitations deliberately retain NULL ownership: a new role cannot
-- claim another staff member's existing observer capability.
ALTER TABLE account_users DROP CONSTRAINT account_users_role_check;
ALTER TABLE account_users ADD CONSTRAINT account_users_role_check
    CHECK (role IN ('student', 'teacher', 'interviewer', 'admin'));

ALTER TABLE interview_sessions ADD COLUMN created_by_user_id TEXT REFERENCES account_users(id);
ALTER TABLE live_rooms ADD COLUMN created_by_user_id TEXT REFERENCES account_users(id);
