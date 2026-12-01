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
 * Which links predate the rule isn't recorded, so every link not yet checked counts: an account
 * linked under the rule since then links again the same way, from its own session.
 */
import type { AccessRole } from '../../generated/prisma/client.js';
import { ADMIN_LEVEL, accessOf, isAdminLevel } from '../../auth/middleware.js';
import { permissionsFor } from '../../auth/permissions.js';
import { audit, type Tx } from '../../lib/db.js';
import { notify, usersWithPermission } from '../notifications/notifier.js';
import { mustLinkFirst } from './sso.js';

export async function clearPreRuleSsoLinks(tx: Tx, tenantId: string, now = new Date()): Promise<number> {
  const linked = await tx.user.findMany({ where: { ssoSubject: { not: null }, ssoLinkCheckedAt: null, status: 'ACTIVE' }, select: { id: true, roles: true, firstName: true, lastName: true } });
  let cleared = 0;
  for (const u of linked) {
    const why = mustLinkFirst(u.roles) ? 'keeps_password' : (await customAdmin(tenantId, u.id, u.roles)) ? 'custom_admin' : null;
    if (!why) {
      await tx.user.updateMany({ where: { id: u.id, ssoLinkCheckedAt: null }, data: { ssoLinkCheckedAt: now } });
      continue;
    }
    const done = await tx.user.updateMany({ where: { id: u.id, ssoLinkCheckedAt: null, ssoSubject: { not: null } }, data: { ssoSubject: null } });
    if (!done.count) continue;
    cleared++;
    await audit(tx, { tenantId, actorId: null, action: 'auth.sso.link_cleared', entity: 'User', entityId: u.id, after: { reason: why } });
    const hr = await usersWithPermission(tx, tenantId, 'users.write', [u.id]);
    await notify(tx, tenantId, [
      { userId: u.id, type: 'sso_link_cleared', link: '/profile' },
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
