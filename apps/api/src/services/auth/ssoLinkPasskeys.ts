/**
 * The passkey reset at release (the owner's decision, 2026-12-22): an administrator who has, or had, a
 * single sign-on link from before the linking rule loses every passkey, however it was added, once, and
 * sets up a new one. Whoever held such a link could have added a passkey, and a passkey is exactly what
 * makes a new link. An hourly job does it (ssoLinks.ts), or the person's own linking
 * sign-in when that comes first (sso.ts).
 *
 * `auth.sso.passkeys_reset` audit rows, written with the reset, make it happen once: one per person, so
 * a passkey set up afterwards is never touched, and one for the organization when the run has been
 * through it, so someone made an administrator later isn't reset then.
 */
import { endAllSignIns } from '../../auth/endSignIns.js';
import { advisoryLock, audit, type Tx } from '../../lib/db.js';
import { notify, usersWithPermission } from '../notifications/notifier.js';

const RESET = 'auth.sso.passkeys_reset';

/** Resets and linking sign-ins of one organization, one after the other. Take it before any person's lock. */
export const lockResets = (tx: Tx, tenantId: string) => advisoryLock(tx, `sso-passkeys-reset:${tenantId}`);

const resetOnRecord = async (tx: Tx, entity: 'Tenant' | 'User', entityId: string) =>
  !!(await tx.auditLog.findFirst({ where: { entity, entityId, action: RESET }, select: { id: true } }));

/** Whether the release's run has been through this organization. */
export const releaseRunDone = (tx: Tx, tenantId: string) => resetOnRecord(tx, 'Tenant', tenantId);
/** `people`: how many the run reset, over all its attempts when one was cut short. */
export async function recordReleaseRun(tx: Tx, tenantId: string): Promise<void> {
  const people = await tx.auditLog.count({ where: { entity: 'User', action: RESET, actorId: null } });
  await audit(tx, { tenantId, actorId: null, action: RESET, entity: 'Tenant', entityId: tenantId, after: { people } });
}

/** Single sign-ons from before the linking rule took effect here (sso_link_rule_since, db/rls.sql); all of them where that isn't known. */
async function beforeRule(tx: Tx) {
  const since = (await tx.$queryRaw<Array<{ since: Date | null }>>`SELECT sso_link_rule_since() AS since`)[0]?.since ?? null;
  return { action: 'auth.sso', ...(since ? { at: { lt: since } } : {}) };
}
/** Links the clean-up of old links removed. Not `linked_again`: that one may have been made under the rule. */
const CLEANED_UP = { entity: 'User', action: 'auth.sso.link_cleared', OR: ['keeps_password', 'custom_admin'].map((reason) => ({ after: { path: ['reason'], equals: reason } })) };

/**
 * Which of these people the audit log shows with a link from before the rule, whatever became of it
 * since: the account was linked at its first single sign-on, and each one is on record.
 */
export async function peopleOnRecord(tx: Tx, ids: string[]): Promise<Set<string>> {
  const signedIn = await tx.auditLog.groupBy({ by: ['actorId'], where: { ...(await beforeRule(tx)), actorId: { in: ids } } });
  const cleared = await tx.auditLog.findMany({ where: { ...CLEANED_UP, entityId: { in: ids } }, select: { entityId: true } });
  return new Set([...signedIn.map((r) => r.actorId), ...cleared.map((r) => r.entityId)].filter((id): id is string => !!id));
}

interface Link { id: string; tenantId: string; ssoSubject: string | null; ssoLinkCheckedAt: Date | null }
/** A link nobody has held to the rule yet: every link made under it is stamped. */
export const unchecked = (u: Pick<Link, 'ssoSubject' | 'ssoLinkCheckedAt'>) => !!u.ssoSubject && !u.ssoLinkCheckedAt;

/**
 * Whether this administrator's reset is still to come: they have, or had, a link from before the rule
 * and weren't reset yet. An unchecked link counts too when no single sign-on is on record for it.
 */
export async function resetDue(tx: Tx, u: Link): Promise<boolean> {
  if (await resetOnRecord(tx, 'User', u.id)) return false;
  if (!unchecked(u) && (await releaseRunDone(tx, u.tenantId))) return false;
  if (await tx.auditLog.findFirst({ where: { ...(await beforeRule(tx)), actorId: u.id }, select: { id: true } })) return true;
  if (unchecked(u)) return !(await tx.auditLog.findFirst({ where: { action: 'auth.sso', actorId: u.id }, select: { id: true } }));
  return !!(await tx.auditLog.findFirst({ where: { ...CLEANED_UP, entityId: u.id }, select: { id: true } }));
}

type Person = Link & { firstName: string; lastName: string; email: string; locale: string; status: string };

/**
 * Removes the person's passkeys and their link from before the rule, ends every session and unused
 * sign-in link, records it, and tells the person and the HR administrators. Call with their sessions
 * locked (lockSessions 'end') and `resetDue` read under that lock. `relinks`: they link again at their
 * next single sign-on (custom-role administrators), not from their own session. A link made again under
 * the rule stays, and they aren't told to link again, unless the caller is `unlinking` everyone: then it
 * goes here, with what they are told. `hr`: the HR administrators, when the caller has them already.
 */
export async function resetPasskeys(tx: Tx, u: Person, o: { actorId: string | null; reason: string; relinks: boolean; unlinking?: boolean; hr?: readonly string[] }): Promise<void> {
  const { tenantId } = u;
  const linkStays = !!u.ssoSubject && !unchecked(u) && !o.unlinking;
  const { count: passkeysRemoved } = await tx.passkey.deleteMany({ where: { userId: u.id } });
  if (u.ssoSubject && !linkStays) {
    await tx.user.update({ where: { id: u.id }, data: { ssoSubject: null } });
    await audit(tx, { tenantId, actorId: o.actorId, action: 'auth.sso.link_cleared', entity: 'User', entityId: u.id, after: { reason: o.reason, passkeysRemoved } });
  }
  await endAllSignIns(tx, u.id);
  await audit(tx, { tenantId, actorId: o.actorId, action: RESET, entity: 'User', entityId: u.id, after: { reason: o.reason, passkeysRemoved } });
  const suffix = passkeysRemoved ? '_passkeys' : '';
  const what = linkStays ? 'sso_link_kept' : 'sso_link_cleared';
  // Without the person: working out their access now would cache their sessions as they were before this commits.
  const hr = o.hr?.filter((id) => id !== u.id) ?? (await usersWithPermission(tx, tenantId, 'users.write', [u.id]));
  await notify(tx, tenantId, [
    { userId: u.id, type: `${what}${o.relinks && !linkStays ? '_relink' : ''}${suffix}`, link: '/profile' },
    ...hr.map((userId) => ({ userId, type: `staff_${what}${suffix}`, params: { name: `${u.firstName} ${u.lastName}` }, link: `/manage/staff/person?id=${u.id}` })),
  ]);
  // They're signed out and have no passkey, so they can't read the note above: what to do goes by email too.
  if (passkeysRemoved && u.status === 'ACTIVE') {
    await tx.emailOutbox.create({ data: { tenantId, toEmail: u.email, template: linkStays ? 'sso_passkeys_removed_link_kept' : o.relinks ? 'sso_passkeys_removed_relink' : 'sso_passkeys_removed', locale: u.locale, params: {} } });
  }
}
