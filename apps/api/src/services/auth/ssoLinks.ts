/**
 * Single sign-on links made before the linking rule (PR #107, SEC-06). Until then any account was
 * bound to whichever directory account first signed in with its email, so whoever controlled the
 * identity provider could bind an administrator's account to an identity of their choosing. The
 * rule now refuses that for accounts that keep a password under enforced sign-on (mustLinkFirst):
 * they link only from their own recent sign-in with a second factor.
 *
 * This removes, once, the links that rule would have refused, plus those of custom-role
 * administrators (admin-level powers from a custom role). The person links again on their next
 * single sign-on under the current rule. Each removal is audited, and the person and the HR
 * administrators are told. Links the rule allows are kept and stamped, so each runs once.
 *
 * A link counts as made before the rule when the person's first single sign-on (the audit log's first
 * `auth.sso`, which is when it was linked) came before the rule took effect here (sso_link_rule_since,
 * db/rls.sql), or isn't on record. Clearing a link also ends every session and unused sign-in link
 * the person has, as a password reset does: a session the link opened mustn't outlive it.
 */
import type { AccessRole } from '../../generated/prisma/client.js';
import { ADMIN_LEVEL, accessOf, isAdminLevel } from '../../auth/middleware.js';
import { permissionsFor } from '../../auth/permissions.js';
import { lockSessions } from '../../auth/tokens.js';
import { audit, type Tx } from '../../lib/db.js';
import { notify, usersWithPermission } from '../notifications/notifier.js';
import { forgetSessions } from '../people/customRoles.js';
import { mustLinkFirst } from './sso.js';

export async function clearPreRuleSsoLinks(tx: Tx, tenantId: string, now = new Date()): Promise<number> {
  const linked = await tx.user.findMany({ where: { ssoSubject: { not: null }, ssoLinkCheckedAt: null }, select: { id: true, roles: true, firstName: true, lastName: true } });
  if (!linked.length) return 0;
  const since = (await tx.$queryRaw<Array<{ since: Date | null }>>`SELECT sso_link_rule_since() AS since`)[0]?.since ?? null;
  let cleared = 0;
  for (const u of linked) {
    const why = mustLinkFirst(u.roles) ? 'keeps_password' : (await customAdmin(tenantId, u.id, u.roles)) ? 'custom_admin' : null;
    // Linked at their first single sign-on: after the rule took effect, the rule made it.
    const first = why && since ? await tx.auditLog.findFirst({ where: { actorId: u.id, action: 'auth.sso' }, orderBy: { at: 'asc' }, select: { at: true } }) : null;
    if (!why || (since && first && first.at >= since)) {
      await tx.user.updateMany({ where: { id: u.id, ssoLinkCheckedAt: null }, data: { ssoLinkCheckedAt: now } });
      continue;
    }
    await lockSessions(tx, u.id, 'end');
    const done = await tx.user.updateMany({ where: { id: u.id, ssoLinkCheckedAt: null, ssoSubject: { not: null } }, data: { ssoSubject: null, sessionsVersion: { increment: 1 } } });
    if (!done.count) continue;
    cleared++;
    // Every session ends (refreshes in progress too, under the lock; access tokens through the version), and unused links.
    await tx.refreshToken.updateMany({ where: { userId: u.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.authToken.updateMany({ where: { userId: u.id, usedAt: null }, data: { usedAt: new Date() } });
    await forgetSessions(u.id, tx);
    await audit(tx, { tenantId, actorId: null, action: 'auth.sso.link_cleared', entity: 'User', entityId: u.id, after: { reason: why } });
    const hr = await usersWithPermission(tx, tenantId, 'users.write', [u.id]);
    await notify(tx, tenantId, [
      // A custom-role administrator links again at their next single sign-on; the others from their own session.
      { userId: u.id, type: why === 'custom_admin' ? 'sso_link_cleared_relink' : 'sso_link_cleared', link: '/profile' },
      ...hr.map((userId) => ({ userId, type: 'staff_sso_link_cleared', params: { name: `${u.firstName} ${u.lastName}` }, link: `/manage/staff/person?id=${u.id}` })),
    ]);
  }
  return cleared;
}

/** Admin-level powers that come from a custom role (or an override), not from the built-in roles. */
async function customAdmin(tenantId: string, userId: string, roles: AccessRole[]): Promise<boolean> {
  const access = await accessOf(tenantId, userId, roles);
  // Access that can't be read is treated as admin-level, as at sign-in (sso.ts): fail closed.
  if (!access) return isAdminLevel(ADMIN_LEVEL);
  const builtIn = permissionsFor(roles);
  return isAdminLevel([...access.permissions].filter((p) => !builtIn.has(p)));
}
