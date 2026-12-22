/**
 * Single sign-on links made before the linking rule (PR #107, SEC-06). Until then any account was
 * bound to whichever directory account first signed in with its email, so whoever controlled the
 * identity provider could bind an administrator's account to an identity of their choosing. The
 * rule now refuses that for accounts that keep a password under enforced sign-on (mustLinkFirst):
 * they link only from their own recent sign-in with a passkey.
 *
 * This removes, once, the links that rule would have refused, plus those of custom-role
 * administrators (admin-level powers from a custom role). The person links again on their next
 * single sign-on under the current rule. Each removal is audited, and the person and the HR
 * administrators are told. Links the rule allows are kept and stamped, so each runs once.
 *
 * A link counts as made before the rule when the person's first single sign-on (the audit log's first
 * `auth.sso`, which is when it was linked) came before the rule took effect here (sso_link_rule_since,
 * db/rls.sql), or isn't on record. Clearing a link also ends every session and unused sign-in link
 * the person has, as a password reset does: a session the link opened mustn't outlive it. Nor may a
 * passkey set up from such a session: those are removed too (ssoLinkPasskeys.ts).
 */
import type { AccessRole } from '../../generated/prisma/client.js';
import { ADMIN_LEVEL, accessOf, isAdminLevel } from '../../auth/middleware.js';
import { permissionsFor } from '../../auth/permissions.js';
import { lockSessions } from '../../auth/tokens.js';
import type { Tx } from '../../lib/db.js';
import { mustLinkFirst } from './sso.js';
import { endLinkAccess, linkedBeforeRule } from './ssoLinkPasskeys.js';

export async function clearPreRuleSsoLinks(tx: Tx, tenantId: string, now = new Date()): Promise<number> {
  const linked = await tx.user.findMany({ where: { ssoSubject: { not: null }, ssoLinkCheckedAt: null }, select: { id: true, roles: true, firstName: true, lastName: true, email: true, locale: true, status: true } });
  let cleared = 0;
  for (const u of linked) {
    const why = mustLinkFirst(u.roles) ? 'keeps_password' : (await customAdmin(tenantId, u.id, u.roles)) ? 'custom_admin' : null;
    // Linked at their first single sign-on: after the rule took effect, the rule made it.
    if (!why || !(await linkedBeforeRule(tx, u.id))) {
      await tx.user.updateMany({ where: { id: u.id, ssoLinkCheckedAt: null }, data: { ssoLinkCheckedAt: now } });
      continue;
    }
    await lockSessions(tx, u.id, 'end');
    const done = await tx.user.updateMany({ where: { id: u.id, ssoLinkCheckedAt: null, ssoSubject: { not: null } }, data: { ssoSubject: null } });
    if (!done.count) continue;
    cleared++;
    // The passkeys and sessions the link may have opened end with it, and unused sign-in links.
    // A custom-role administrator links again at their next single sign-on; the others from their own session.
    await endLinkAccess(tx, tenantId, u, { actorId: null, reason: why, relinks: why === 'custom_admin', tell: true });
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
