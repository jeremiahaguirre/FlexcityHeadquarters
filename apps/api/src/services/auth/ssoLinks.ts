/**
 * Single sign-on links made before the linking rule (PR #107, SEC-06). Until then any account was
 * bound to whichever directory account first signed in with its email, so whoever controlled the
 * identity provider could bind an administrator's account to an identity of their choosing. The
 * rule now refuses that for accounts that keep a password under enforced sign-on (mustLinkFirst):
 * they link only from their own recent sign-in with a passkey.
 *
 * This removes, once, the links that rule would have refused, plus those of custom-role
 * administrators (admin-level powers from a custom role), and with each link every passkey the person
 * has, every session and every unused sign-in link (ssoLinkPasskeys.ts). Its first time through an
 * organization, right after the release, it also resets the administrators whose link from before the
 * rule is already gone, which the audit log still shows. The person links again under the current rule.
 * Links the rule allows are kept and stamped, so each runs once.
 *
 * It runs with the hourly retention job, whose first round is at the worker's start, and right before
 * a change of provider empties every link (routes/sso.ts).
 *
 * A link counts as made before the rule when the person's first single sign-on (the audit log's first
 * `auth.sso`, which is when it was linked) came before the rule took effect here (sso_link_rule_since,
 * db/rls.sql), or isn't on record.
 */
import type { AccessRole } from '../../generated/prisma/client.js';
import { isAdminLevel } from '../../auth/middleware.js';
import { permissionsFor } from '../../auth/permissions.js';
import { lockSessions } from '../../auth/tokens.js';
import type { Tx } from '../../lib/db.js';
import { customAccess } from '../people/customRoles.js';
import { tenantSettings, withoutDisabled } from '../platform/features.js';
import { permissionsWithOverrides } from '../platform/roleOverrides.js';
import { mustLinkFirst } from './sso.js';
import { lockResets, peopleOnRecord, recordReleaseRun, releaseRunDone, resetDue, resetPasskeys } from './ssoLinkPasskeys.js';

/** Returns how many administrators were reset. */
export async function clearPreRuleSsoLinks(tx: Tx, tenantId: string, now = new Date()): Promise<number> {
  const notChecked = { ssoSubject: { not: null }, ssoLinkCheckedAt: null };
  if ((await releaseRunDone(tx, tenantId)) && !(await tx.user.findFirst({ where: notChecked, select: { id: true } }))) return 0;
  // One at a time per organization: a second run waits here, then finds each person already reset.
  await lockResets(tx, tenantId);
  const firstRun = !(await releaseRunDone(tx, tenantId));
  const onRecord = firstRun ? await peopleOnRecord(tx) : [];
  const people = await tx.user.findMany({ where: { OR: [notChecked, { id: { in: onRecord }, anonymizedAt: null }] }, select: { id: true, roles: true }, orderBy: { id: 'asc' } });
  const keep: string[] = [];
  let reset = 0;
  for (const { id, roles } of people) {
    const why = mustLinkFirst(roles) ? 'keeps_password' : (await customAdmin(tenantId, id, roles)) ? 'custom_admin' : null;
    if (!why) {
      keep.push(id);
      continue;
    }
    await lockSessions(tx, id, 'end');
    const u = await tx.user.findUniqueOrThrow({ where: { id } });
    // Reset already, or linked at a first single sign-on after the rule took effect: the link stays.
    if (!(await resetDue(tx, u))) {
      keep.push(id);
      continue;
    }
    // A custom-role administrator links again at their next single sign-on; the others from their own session.
    await resetPasskeys(tx, u, { actorId: null, reason: why, relinks: why === 'custom_admin' });
    reset++;
  }
  await tx.user.updateMany({ where: { id: { in: keep }, ...notChecked }, data: { ssoLinkCheckedAt: now } });
  if (firstRun) await recordReleaseRun(tx, tenantId, reset);
  return reset;
}

/** Admin-level powers that come from a custom role (or an override), not from the built-in roles; also of people who aren't active now. */
async function customAdmin(tenantId: string, userId: string, roles: AccessRole[]): Promise<boolean> {
  const [{ features, overrides }, custom] = await Promise.all([tenantSettings(tenantId), customAccess(tenantId, userId)]);
  const builtIn = permissionsFor(roles);
  return isAdminLevel([...withoutDisabled(new Set([...permissionsWithOverrides(roles, overrides), ...custom.perms]), features)].filter((p) => !builtIn.has(p)));
}
