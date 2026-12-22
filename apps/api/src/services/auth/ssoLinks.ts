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
 * It runs as the worker's hourly job `sso-link-reset`, whose first round is at the worker's start, and
 * right before a change of provider empties every link (routes/sso.ts).
 *
 * It takes many short transactions, so its size isn't held to one's time limit: the accounts are read a
 * page at a time, and each administrator is reset in a transaction of their own. A run that fails or is
 * stopped leaves whole resets behind it, and the ordinary links not stamped yet; the next one goes
 * through everyone again and finds those people done.
 *
 * A link counts as made before the rule when the person's first single sign-on (the audit log's first
 * `auth.sso`, which is when it was linked) came before the rule took effect here (sso_link_rule_since,
 * db/rls.sql), or isn't on record.
 */
import type { AccessRole } from '../../generated/prisma/client.js';
import { ADMIN_LEVEL, isAdminLevel } from '../../auth/middleware.js';
import { permissionsFor, type Permission } from '../../auth/permissions.js';
import { lockSessions } from '../../auth/tokens.js';
import { type Tx, withTenant } from '../../lib/db.js';
import { captureError } from '../../lib/errorReporter.js';
import { usersWithPermission } from '../notifications/notifier.js';
import { isAllowedCustomPermission } from '../people/customRoles.js';
import { type TenantSettings, tenantSettings, withoutDisabled } from '../platform/features.js';
import { permissionsWithOverrides } from '../platform/roleOverrides.js';
import { mustLinkFirst } from './sso.js';
import { lockResets, peopleOnRecord, recordReleaseRun, releaseRunDone, resetDue, resetPasskeys, unchecked } from './ssoLinkPasskeys.js';

/** Accounts read, and ordinary links stamped, per transaction. */
const PAGE = 1000;
const NOT_CHECKED = { ssoSubject: { not: null }, ssoLinkCheckedAt: null };
type Why = 'keeps_password' | 'custom_admin';

/** Whether nothing is left to do here. Once true it stays true: every new link is stamped when it is made. */
export async function preRuleLinksCleared(tx: Tx, tenantId: string): Promise<boolean> {
  return (await releaseRunDone(tx, tenantId)) && !(await tx.user.findFirst({ where: NOT_CHECKED, select: { id: true } }));
}

interface RunOptions { unlinking?: boolean; pageSize?: number }

/**
 * Goes through the whole organization, in transactions of its own, and returns how many administrators
 * it reset. Throws at the end if any reset failed; what was done stays. `unlinking`: the caller empties
 * every link right after (a change of provider), so the links of those reset go now, also the ones made
 * again under the rule, and what they are told is true whether or not the change then goes through.
 */
export async function clearPreRuleSsoLinks(tenantId: string, now = new Date(), o: RunOptions = {}): Promise<number> {
  const start = await withTenant(tenantId, async (tx) => ({ cleared: await preRuleLinksCleared(tx, tenantId), firstRun: !(await releaseRunDone(tx, tenantId)) }));
  if (start.cleared) return 0;
  let reset = 0;
  if (start.firstRun) {
    reset += await everyPage(tenantId, now, o, true);
    // Only now, with every administrator done: until then a run starts over.
    await withTenant(tenantId, async (tx) => {
      await lockResets(tx, tenantId);
      if (!(await releaseRunDone(tx, tenantId))) await recordReleaseRun(tx, tenantId);
    });
  }
  // The ordinary links are stamped last. A run that failed leaves them unstamped, so whoever becomes an
  // administrator before the next one still has theirs taken for what it is: a link from before the rule.
  return reset + (await everyPage(tenantId, now, o, false));
}

/** One time through the accounts. A person whose reset fails doesn't hold up those after them; it fails once it is through. */
async function everyPage(tenantId: string, now: Date, o: RunOptions, firstRun: boolean): Promise<number> {
  const failures: unknown[] = [];
  let reset = 0;
  let hr: string[] | undefined;
  try {
    for (let after: string | undefined; ; ) {
      const settings = await tenantSettings(tenantId);
      const page = await withTenant(tenantId, (tx) => checkPage(tx, tenantId, { after, size: o.pageSize ?? PAGE, firstRun, settings, now }));
      // Who hears of each reset, worked out once and before them: with many HR administrators that takes seconds.
      if (page.admins.length) hr ??= await withTenant(tenantId, (tx) => usersWithPermission(tx, tenantId, 'users.write'), { timeoutMs: 120_000 });
      for (const a of page.admins) {
        try {
          if (await withTenant(tenantId, (tx) => resetOne(tx, tenantId, a, { now, hr: hr ?? [], unlinking: o.unlinking }))) reset++;
        } catch (e) {
          failures.push(e);
        }
      }
      if (!page.last) break;
      after = page.last;
    }
    if (failures.length) throw failures[0];
  } catch (e) {
    // The caller reports the one thrown; the failed resets it isn't about are reported here.
    for (const f of failures) if (f !== e) captureError(f, { source: 'other', tenantId, tags: { job: 'sso-link-reset' } });
    throw e;
  }
  return reset;
}

/**
 * The next accounts by id: returns the administrators who may have, or have had, a link from before the
 * rule. The first run looks at every account (the audit log may show a link that is gone) and stamps
 * nothing; after it, only links not checked yet are looked at, and those the rule allows are stamped.
 */
async function checkPage(tx: Tx, tenantId: string, o: { after: string | undefined; size: number; firstRun: boolean; settings: TenantSettings; now: Date }): Promise<{ admins: Array<{ id: string; why: Why }>; last: string | null }> {
  await lockResets(tx, tenantId);
  const people = await tx.user.findMany({
    where: { ...(o.after ? { id: { gt: o.after } } : {}), ...(o.firstRun ? { OR: [NOT_CHECKED, { anonymizedAt: null }] } : NOT_CHECKED) },
    select: { id: true, roles: true, ssoSubject: true, ssoLinkCheckedAt: true },
    orderBy: { id: 'asc' },
    take: o.size,
  });
  const isCustomAdmin = await customAdmins(tx, people.map((p) => p.id), o.settings);
  const whyOf = (p: { id: string; roles: AccessRole[] }): Why | null => (mustLinkFirst(p.roles) ? 'keeps_password' : isCustomAdmin(p.id, p.roles) ? 'custom_admin' : null);
  const admins = people.flatMap((p) => {
    const why = whyOf(p);
    return why ? [{ id: p.id, why, unchecked: unchecked(p) }] : [];
  });
  const adminIds = new Set(admins.map((a) => a.id));
  const keep = o.firstRun ? [] : people.filter((p) => unchecked(p) && !adminIds.has(p.id)).map((p) => p.id);
  if (keep.length) await tx.user.updateMany({ where: { id: { in: keep }, ...NOT_CHECKED }, data: { ssoLinkCheckedAt: o.now } });
  const gone = admins.filter((a) => !a.unchecked).map((a) => a.id);
  const onRecord = o.firstRun && gone.length ? await peopleOnRecord(tx, gone) : new Set<string>();
  return {
    admins: admins.filter((a) => a.unchecked || onRecord.has(a.id)).map(({ id, why }) => ({ id, why })),
    last: people.length === o.size ? people[people.length - 1]!.id : null,
  };
}

/** Resets one administrator, or stamps their link when no reset is due. One at a time per organization, also between two runs. */
async function resetOne(tx: Tx, tenantId: string, { id, why }: { id: string; why: Why }, o: { now: Date; hr: string[]; unlinking?: boolean }): Promise<boolean> {
  await lockResets(tx, tenantId);
  await lockSessions(tx, id, 'end');
  const u = await tx.user.findUnique({ where: { id } });
  if (!u) return false;
  // Reset already, or linked at a first single sign-on after the rule took effect: the link stays.
  if (!(await resetDue(tx, u))) {
    if (unchecked(u)) await tx.user.update({ where: { id }, data: { ssoLinkCheckedAt: o.now } });
    return false;
  }
  // A custom-role administrator links again at their next single sign-on; the others from their own session.
  await resetPasskeys(tx, u, { actorId: null, reason: why, relinks: why === 'custom_admin', unlinking: o.unlinking, hr: o.hr });
  return true;
}

/**
 * Which of these people have admin-level powers that come from a custom role (or an override), not from
 * the built-in roles; also of people who aren't active now. Their admin-level custom roles are read
 * together, not in a transaction per person.
 */
async function customAdmins(tx: Tx, ids: string[], { features, overrides }: TenantSettings): Promise<(userId: string, roles: AccessRole[]) => boolean> {
  const rows = await tx.userCustomRole.findMany({ where: { userId: { in: ids }, customRole: { permissions: { hasSome: [...ADMIN_LEVEL] } } }, select: { userId: true, customRole: { select: { permissions: true } } } });
  const custom = new Map<string, Permission[]>();
  for (const r of rows) custom.set(r.userId, [...(custom.get(r.userId) ?? []), ...r.customRole.permissions.filter(isAllowedCustomPermission)]);
  return (userId, roles) => {
    const builtIn = permissionsFor(roles);
    const held = new Set<Permission>([...permissionsWithOverrides(roles, overrides), ...(custom.get(userId) ?? [])]);
    return isAdminLevel([...withoutDisabled(held, features)].filter((p) => !builtIn.has(p)));
  };
}
