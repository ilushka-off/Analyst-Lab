/** Product permissions. Identity and role are supplied by the account service. */
export const ACCOUNT_ROLE_TITLES = Object.freeze({ student: 'Студент', interviewer: 'Собеседующий', teacher: 'Преподаватель', admin: 'Администратор' });
export const isAccountRole = role => typeof role === 'string' && Object.hasOwn(ACCOUNT_ROLE_TITLES, role);
export const canShareAssignments = user => ['teacher', 'interviewer', 'admin'].includes(user?.role);
export const canUsePersonalPractice = user => ['student', 'interviewer'].includes(user?.role);
