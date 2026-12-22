/**
 * What goes with a single sign-on link from before the linking rule when it is cleared, by the daily
 * run (ssoLinks.ts) or at the person's own sign-in (sso.ts): the passkeys set up through it, every
 * session and unused sign-in link, and a note to the person and the HR administrators.
 *
 * An account may set up its first passkey from a single sign-on that didn't prove one, so whoever
 * held the old link could have. That passkey would outlive the link, and a passkey is exactly what
 * makes a new link. Such a first passkey is on record: `passkey.add` with `afterUnprovenSso`.
 */
import { endAllSignIns } from '../../auth/endSignIns.js';
import { audit, type Tx } from '../../lib/db.js';
import { notify, usersWithPermission } from '../notifications/notifier.js';

/** A passkey is stored moments before its audit row, in the same transaction (15 seconds at most, lib/db.ts). */
const SAME_ENROLMENT_MS = 60_000;

/**
 * Whether the person's link was made before the linking rule took effect here (sso_link_rule_since,
 * db/rls.sql): their first single sign-on, which is when it was linked, came earlier or isn't on record.
 */
export async function linkedBeforeRule(tx: Tx, userId: string): Promise<boolean> {
  const since = (await tx.$queryRaw<Array<{ since: Date | null }>>`SELECT sso_link_rule_since() AS since`)[0]?.since ?? null;
  if (!since) return true;
  const first = await tx.auditLog.findFirst({ where: { actorId: userId, action: 'auth.sso' }, orderBy: { at: 'asc' }, select: { at: true } });
  return !first || first.at < since;
}

/**
 * Removes the passkeys added from the person's first enrolment through an unproven single sign-on
 * onwards: whoever held that one could have added the others. Null when there was no such enrolment.
 */
async function removeLinkPasskeys(tx: Tx, userId: string): Promise<number | null> {
  const first = await tx.auditLog.findFirst({
    where: { entity: 'User', entityId: userId, actorId: userId, action: 'passkey.add', after: { path: ['afterUnprovenSso'], equals: true } },
    orderBy: { at: 'asc' },
    select: { at: true },
  });
  if (!first) return null;
  const gone = await tx.passkey.deleteMany({ where: { userId, createdAt: { gte: new Date(first.at.getTime() - SAME_ENROLMENT_MS) } } });
  return gone.count;
}

type Person = { id: string; firstName: string; lastName: string; email: string; locale: string; status: string };

/**
 * Call with the person's sessions locked (lockSessions 'end') and in the transaction that clears or
 * replaces the link. `relinks`: they link again at their next single sign-on (custom-role
 * administrators), not from their own session. `tell`: also when no passkey was removed. `passkeys`:
 * false when the link was made under the rule, from the person's own session, so its passkeys stay.
 * Returns whether a passkey had been set up through an unproven single sign-on.
 */
export async function endLinkAccess(tx: Tx, tenantId: string, u: Person, o: { actorId: string | null; reason: string; relinks: boolean; tell: boolean; passkeys?: boolean }): Promise<{ enrolledThroughLink: boolean }> {
  const removed = o.passkeys === false ? null : await removeLinkPasskeys(tx, u.id);
  await endAllSignIns(tx, u.id);
  await audit(tx, { tenantId, actorId: o.actorId, action: 'auth.sso.link_cleared', entity: 'User', entityId: u.id, after: { reason: o.reason, passkeysRemoved: removed ?? 0 } });
  if (removed || o.tell) {
    const suffix = removed ? '_passkeys' : '';
    const hr = await usersWithPermission(tx, tenantId, 'users.write', [u.id]);
    await notify(tx, tenantId, [
      { userId: u.id, type: `${o.relinks ? 'sso_link_cleared_relink' : 'sso_link_cleared'}${suffix}`, link: '/profile' },
      ...hr.map((userId) => ({ userId, type: `staff_sso_link_cleared${suffix}`, params: { name: `${u.firstName} ${u.lastName}` }, link: `/manage/staff/person?id=${u.id}` })),
    ]);
  }
  // They're signed out and have no passkey, so they can't read the note above: what to do goes by email too.
  if (removed && u.status === 'ACTIVE') {
    await tx.emailOutbox.create({ data: { tenantId, toEmail: u.email, template: o.relinks ? 'sso_passkeys_removed_relink' : 'sso_passkeys_removed', locale: u.locale, params: {} } });
  }
  return { enrolledThroughLink: removed !== null };
}
