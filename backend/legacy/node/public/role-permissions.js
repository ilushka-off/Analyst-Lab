/** Shared product rule. Identity and role are supplied by the account service. */
export const canShareAssignments = user => user?.role === 'teacher' || user?.role === 'admin';
