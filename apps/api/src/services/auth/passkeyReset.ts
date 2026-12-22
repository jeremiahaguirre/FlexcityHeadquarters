/**
 * Passkey reset (D-35): a one-time enrolment link for someone who lost their only passkey, now that
 * every city staff role needs one (D-38). Sent only by:
 *   - a Dev console admin;
 *   - an HR administrator (within their own department when their role is limited to one);
 *   - the designated manager of a department, for people in that department.
 * Supervisors and other managers can't. The link goes to the person's sign-in email, works once and
 * for 30 minutes (authTokens.ts), and is used from their own signed-in session: it removes their
 * passkeys, ends their other sessions and lets them set up a new one, as a confirmed code would.
 * Using one retires every other link sent to them. Sending and using it are audited, and the person
 * and the HR administrators are told. Who sent it is checked when it is sent, not again when it is
 * used: it goes only to the person, for at most 30 minutes.
 */
import { appUrl, issueAuthToken } from '../../auth/authTokens.js';
import type { AuthContext } from '../../auth/middleware.js';
import { isHrAdmin } from '../../auth/roles.js';
import { lockSessions } from '../../auth/tokens.js';
import { audit, type Tx } from '../../lib/db.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { notify, usersWithPermission } from '../notifications/notifier.js';
import { userInScope } from '../people/scope.js';

export type ResetVia = 'hr' | 'department_manager' | 'dev_console';

const notAllowed = () => new HttpError(403, 'PASSKEY_RESET_NOT_ALLOWED', 'Only HR, the person’s department manager or FH can send a passkey reset.');

/** Which right lets this person send a reset to `targetId`, or a refusal. */
export async function resetRightOf(tx: Tx, a: AuthContext, targetId: string): Promise<ResetVia> {
  if (targetId === a.userId) throw new HttpError(403, 'PASSKEY_RESET_SELF', 'Someone else has to send you a passkey reset.');
  if (isHrAdmin(a.roles) && (await userInScope(tx, a.scope, targetId))) return 'hr';
  // The designated manager of a department the person works in (a position in it).
  const managed = await tx.departmentManager.findMany({ where: { userId: a.userId }, select: { departmentId: true } });
  if (managed.length) {
    const inDept = await tx.userPosition.count({ where: { userId: targetId, position: { departmentId: { in: managed.map((m) => m.departmentId) } } } });
    if (inDept) return 'department_manager';
  }
  throw notAllowed();
}

/** Emails the link, audits it and tells the person and the HR administrators. */
export async function sendPasskeyReset(tx: Tx, tenantId: string, targetId: string, by: { userId: string | null; via: ResetVia; platformAdminId?: string }) {
  const u = await tx.user.findUnique({ where: { id: targetId }, select: { id: true, email: true, locale: true, firstName: true, lastName: true, status: true } });
  if (!u || u.status !== 'ACTIVE') throw notFound('Active staff member');
  const t = await tx.tenant.findFirstOrThrow({ select: { subdomain: true, name: true } });
  // One send at a time per person: issueAuthToken retires older links before making this one.
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE id = ${u.id}::uuid FOR UPDATE`;
  const raw = await issueAuthToken(tx, tenantId, u.id, 'PASSKEY_RESET');
  await tx.emailOutbox.create({ data: { tenantId, toEmail: u.email, template: 'passkey_reset', locale: u.locale, params: { organization: t.name, link: appUrl(t.subdomain, `/passkey-reset?token=${raw}`), minutes: '30' } } });
  await audit(tx, { tenantId, actorId: by.userId, action: 'passkey.reset_sent', entity: 'User', entityId: u.id, after: { via: by.via, ...(by.platformAdminId ? { platformAdminId: by.platformAdminId } : {}) } });
  const hr = await usersWithPermission(tx, tenantId, 'users.write', [u.id]);
  await notify(tx, tenantId, [
    { userId: u.id, type: 'passkey_reset_sent', link: '/profile' },
    ...hr.map((userId) => ({ userId, type: 'staff_passkey_reset_sent', params: { name: `${u.firstName} ${u.lastName}` }, link: `/manage/staff/person?id=${u.id}` })),
  ]);
}

/**
 * The person uses the link from their own session: once, before it expires. Their passkeys are
 * removed (the lost one may be in someone else's hands) and the session may set up a new one.
 */
export async function usePasskeyReset(tx: Tx, a: AuthContext, raw: string, tokenHash: (s: string) => string): Promise<number> {
  // The person before their links and passkeys, as everything that ends sessions does: the other way round can deadlock.
  await lockSessions(tx, a.userId, 'end');
  const used = await tx.authToken.updateMany({ where: { tokenHash: tokenHash(raw), userId: a.userId, purpose: 'PASSKEY_RESET', usedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date() } });
  if (!used.count) throw new HttpError(404, 'RESET_LINK_INVALID', 'This link has been used, has expired, or is for another account.');
  // Any other link sent to them stops working: it could otherwise remove the passkey set up next.
  await tx.authToken.updateMany({ where: { userId: a.userId, purpose: 'PASSKEY_RESET', usedAt: null }, data: { usedAt: new Date() } });
  const gone = await tx.passkey.deleteMany({ where: { userId: a.userId } });
  await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'passkey.reset_used', entity: 'User', entityId: a.userId, after: { removed: gone.count } });
  const u = await tx.user.findUniqueOrThrow({ where: { id: a.userId }, select: { firstName: true, lastName: true } });
  const hr = await usersWithPermission(tx, a.tenantId, 'users.write', [a.userId]);
  await notify(tx, a.tenantId, hr.map((userId) => ({ userId, type: 'staff_passkey_reset_used', params: { name: `${u.firstName} ${u.lastName}` }, link: `/manage/staff/person?id=${a.userId}` })));
  return gone.count;
}
