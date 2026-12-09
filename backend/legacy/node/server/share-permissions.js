import { canShareAssignments } from '../public/role-permissions.js';
import { AccountError, accountToken, getAccount, hashAccountToken, requireSameOrigin } from './account-service.js';

export const canShareLinks = canShareAssignments;
/** Sharing is a cookie-authorized action, separate from using an existing bearer link. */
export async function requireStaffAccount(request, env, { now = Date.now() } = {}) {
  requireSameOrigin(request);
  const user = await getAccount(request, env, { now });
  if (!user) throw new AccountError(401, 'Войдите в аккаунт преподавателя или администратора.');
  if (!canShareLinks(user)) throw new AccountError(403, 'Это действие доступно преподавателю или администратору.');
  return { user, tokenHash: await hashAccountToken(accountToken(request)) };
}
export const requireSharePermission = requireStaffAccount;

/** Bind the already checked account again at INSERT, after any intervening await. */
export function shareAuthorizationSql(tokenParameter, userParameter, nowParameter) {
  if (![tokenParameter, userParameter, nowParameter].every(value => /^\?[1-9]\d*$/.test(value))) throw new TypeError('Ожидаются параметры SQL.');
  return `EXISTS (SELECT 1 FROM account_sessions sharing_session JOIN account_users sharing_user ON sharing_user.id=sharing_session.user_id AND sharing_user.auth_version=sharing_session.user_version WHERE sharing_session.token_hash=${tokenParameter} AND sharing_session.expires_at>${nowParameter} AND sharing_user.id=${userParameter} AND sharing_user.role IN ('teacher','admin'))`;
}
