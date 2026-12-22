/**
 * Roles an organization defines for any job: a water works operator, a
 * maintenance supervisor, a parks manager, an arena lead, an HR assistant.
 *
 * - A role is any set of capabilities from the catalogue (everything except
 *   the union hub, which follows union membership, not the employer).
 * - A role can be limited to a department: lead and manager capabilities then
 *   reach only people holding the role's positions, and shifts at its facilities.
 * - No escalation: HR and managers can only grant capabilities they hold
 *   themselves, inside their own department. The Dev console can grant any.
 */
import type { Permission } from '../../auth/permissions.js';
import { z } from 'zod';
import { type Tx, withTenant } from '../../lib/db.js';
import { HttpError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { sharedForget } from '../../lib/cacheBus.js';
import { singleFlight } from '../../lib/singleFlight.js';

export const CUSTOM_ROLE_PERMISSIONS = {
  everyday: ['schedule.read', 'shifts.self', 'timeclock.punch', 'pay.self', 'timeoff.self', 'availability.self', 'preferences.self', 'bidding.bid', 'lonework.self', 'expenses.self', 'logbook.write'],
  shiftBoard: ['shiftboard.claim', 'shiftboard.post'],
  safety: ['incidents.create', 'ops.headcount.record'],
  memberServices: ['members.manage', 'lessons.plan', 'fees.manage', 'bookings.manage'],
  winter: ['winter.patrol', 'winter.callout', 'winter.records', 'winter.manage'],
  fleet: ['fleet.inspect', 'fleet.manage'],
  aquatics: ['lessons.teach', 'ops.chemical.record', 'ops.chemical.signoff', 'ops.pool.close', 'ops.status.read', 'ops.page_head_guard', 'deck.rotate', 'ops.configure'],
  lead: ['training.manage', 'users.read', 'users.scheduling', 'schedule.write', 'schedule.assist', 'schedule.templates', 'bidding.manage', 'shiftboard.approve', 'shiftboard.assign_emergency', 'timeoff.approve', 'timeclock.review', 'certs.verify', 'lonework.monitor', 'onboarding.lead', 'overtime.manage', 'coverage.manage', 'expenses.approve', 'announcements.post'],
  manager: ['documents.manage', 'accounting.manage', 'performance.manage', 'grievances.manage', 'injury.manage', 'reliability.read', 'reliability.write', 'discipline.read', 'discipline.write', 'incidents.read', 'care.manage', 'compliance.report', 'payroll.export', 'positions.manage', 'jobs.manage', 'roles.manage'],
  admin: ['policies.manage', 'payroll.approve', 'benefits.manage', 'leave.manage', 'users.write', 'users.privacy', 'audit.read', 'onboarding.hr', 'onboarding.configure', 'accommodation.manage', 'tenant.configure', 'billing.manage'],
} as const satisfies Record<string, readonly Permission[]>;

export const ALLOWED_CUSTOM_PERMISSIONS: ReadonlySet<Permission> = new Set(Object.values(CUSTOM_ROLE_PERMISSIONS).flat());

/**
 * Capabilities whose screen can't work without another (each picks people from the
 * staff list): a role is saved with both, so its menu item never opens on a page
 * that can't load, and the role shows everything it grants. The editor ticks them
 * together; a migration brought roles saved before this rule into line.
 */
export const CUSTOM_PERMISSION_NEEDS: Partial<Record<Permission, Permission[]>> = {
  'roles.manage': ['users.read'],
  'performance.manage': ['users.read'],
  'grievances.manage': ['users.read'],
  'users.write': ['users.read'],
};
export const withNeeds = (perms: readonly Permission[]): Permission[] => [...new Set(perms.flatMap((p) => [p, ...(CUSTOM_PERMISSION_NEEDS[p] ?? [])]))];
export const isAllowedCustomPermission = (p: string): p is Permission => ALLOWED_CUSTOM_PERMISSIONS.has(p as Permission);

/** Capabilities that act on other people or their shifts: these follow a role's department. */
export const SUPERVISORY: ReadonlySet<Permission> = new Set([...CUSTOM_ROLE_PERMISSIONS.lead, ...CUSTOM_ROLE_PERMISSIONS.manager, ...CUSTOM_ROLE_PERMISSIONS.admin, 'winter.callout', 'winter.records', 'winter.manage', 'fleet.manage']);

/**
 * null = the whole organization. Otherwise people who hold one of the positions
 * (or, for the built-in aquatic roles, one of `accessRoles`), and shifts for those
 * positions at the facilities (empty facilityIds = every facility).
 */
export type Scope = { positionIds: string[]; facilityIds: string[]; accessRoles?: string[] } | null;

/** Stands in for "no positions at all", since an empty list means every position. */
export const NO_POSITION = '00000000-0000-0000-0000-000000000000';
/** People an aquatic supervisor sees even before they hold a position. */
export const AQUATIC_ACCESS_ROLES = ['STAFF', 'HEAD_LIFEGUARD', 'FRONT_DESK'];

interface CustomAccess { perms: Set<Permission>; roles: Array<{ perms: Permission[]; positionIds: string[]; facilityIds: string[] }> }
const cache = new Map<string, { at: number } & CustomAccess>();
const TTL_MS = 30_000;
const accessFlight = singleFlight<CustomAccess>();

/** A person's custom roles: their capabilities and departments (cached briefly per person). */
export async function customAccess(tenantId: string, userId: string): Promise<CustomAccess> {
  const key = `${tenantId}:${userId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  return accessFlight.run(key, () => loadCustomAccess(tenantId, userId, key));
}

async function loadCustomAccess(tenantId: string, userId: string, key: string): Promise<CustomAccess> {
  const gen = accessFlight.generation;
  const { rows, inDepartment } = await withTenant(tenantId, async (tx) => {
    const rows = await tx.userCustomRole.findMany({ where: { userId }, include: { customRole: { select: { permissions: true, scopePositionIds: true, scopeFacilityIds: true, scopeDepartmentIds: true } } } });
    const departments = [...new Set(rows.flatMap((r) => r.customRole.scopeDepartmentIds))];
    const positions = departments.length ? await tx.position.findMany({ where: { departmentId: { in: departments } }, select: { id: true, departmentId: true } }) : [];
    return { rows, inDepartment: (ids: string[]) => positions.filter((p) => ids.includes(p.departmentId!)).map((p) => p.id) };
  });
  // Filter again on the way out: the catalogue is the rule, whatever is stored.
  // A role limited to departments reaches every position in them, including new ones.
  const roles = rows.map((r) => {
    const c = r.customRole;
    const fromDepartments = c.scopeDepartmentIds.length ? inDepartment(c.scopeDepartmentIds) : [];
    const positionIds = c.scopeDepartmentIds.length ? [...new Set([...c.scopePositionIds, ...fromDepartments, NO_POSITION])] : c.scopePositionIds;
    return { perms: c.permissions.filter(isAllowedCustomPermission), positionIds, facilityIds: c.scopeFacilityIds };
  });
  const entry = { at: Date.now(), perms: new Set(roles.flatMap((r) => r.perms)), roles };
  if (accessFlight.fresh(gen)) cache.set(key, entry);
  return entry;
}

/**
 * Where a person's supervisory capabilities reach.
 * - HR administrators: every department.
 * - Everyone else who supervises or manages: the departments HR chose them to
 *   manage, plus the departments, positions or facilities their custom roles are
 *   limited to. With none of those they reach no one; only HR sees all departments.
 * - A city that hasn't set up departments yet keeps the old behaviour: built-in
 *   leads and unlimited custom roles reach everyone.
 */
export function scopeOf(builtIn: ReadonlySet<Permission>, access: CustomAccess, ctx: { roles?: readonly string[]; managed?: { hasDepartments: boolean; positionIds: string[]; aquatic: boolean } } = {}): Scope {
  if (ctx.roles?.includes('HR_ADMIN')) return null;
  const builtInLead = [...builtIn].some((p) => SUPERVISORY.has(p));
  const leads = access.roles.filter((r) => r.perms.some((p) => SUPERVISORY.has(p)));
  if (!builtInLead && !leads.length) return null; // supervises no one: nothing to limit
  const limited = leads.filter((r) => r.positionIds.length || r.facilityIds.length);
  if (!ctx.managed?.hasDepartments) {
    if (builtInLead || limited.length < leads.length) return null;
    return { positionIds: [...new Set(limited.flatMap((r) => r.positionIds))], facilityIds: [...new Set(limited.flatMap((r) => r.facilityIds))] };
  }
  const managed = ctx.managed;
  const positionIds = [...new Set([...managed.positionIds, ...limited.flatMap((r) => r.positionIds)])];
  // A facility limit applies only when facilities are all the person was given.
  const facilityIds = !positionIds.length ? [...new Set(limited.flatMap((r) => r.facilityIds))] : [];
  return {
    positionIds: positionIds.length || facilityIds.length ? positionIds : [NO_POSITION],
    facilityIds,
    ...(managed.aquatic ? { accessRoles: AQUATIC_ACCESS_ROLES } : {}),
  };
}

/**
 * The capabilities a person holds for the whole organization, decided per capability, not per
 * person: none when their reach is limited to a department; otherwise those from built-in roles and
 * from custom roles with no limit of their own. A capability that only a limited custom role gives
 * stays limited even when another role makes the person unscoped (a city without departments and a
 * second, unlimited role). HR administrators hold all of theirs for the whole organization.
 */
export function wholeOrganizationPermissions(builtIn: ReadonlySet<Permission>, access: CustomAccess, scope: Scope, roles: readonly string[]): Set<Permission> {
  if (scope) return new Set();
  if (roles.includes('HR_ADMIN')) return new Set([...builtIn, ...access.perms]);
  return new Set([...builtIn, ...access.roles.filter((r) => !r.positionIds.length && !r.facilityIds.length).flatMap((r) => r.perms)]);
}

/** Drops cached permissions here and in every other API process (lib/cacheBus.ts). */
export const forgetCustomPermissions = sharedForget('customRoles', (tenantId) => {
  accessFlight.forget(tenantId ? (k) => k.startsWith(`${tenantId}:`) : undefined);
  if (!tenantId) return cache.clear();
  for (const k of cache.keys()) if (k.startsWith(`${tenantId}:`)) cache.delete(k);
});

/** Who is creating or assigning a role: HR or a manager (null = the Dev console). */
export interface RoleActor { permissions: ReadonlySet<Permission>; scope: Scope; /** Of those, the ones held for the whole organization (wholeOrganizationPermissions). */ wholeOrg?: ReadonlySet<Permission> }

const within = (inner: string[], outer: string[]) => !outer.length || (inner.length > 0 && inner.every((x) => outer.includes(x)));
/** Can this actor grant this role? Only capabilities they hold, only inside their department. */
export function covers(actor: RoleActor | null, role: { permissions: string[]; scopePositionIds: string[]; scopeFacilityIds: string[] }): boolean {
  if (!actor) return true;
  // What the actor holds for the whole organization (older callers without it: their unscoped permissions).
  const whole = actor.wholeOrg ?? (actor.scope ? new Set<Permission>() : actor.permissions);
  // The organization's own administrators (may configure the whole organization) can grant any role.
  if (whole.has('tenant.configure')) return true;
  if (!role.permissions.every((p) => actor.permissions.has(p as Permission))) return false;
  // Unscoped, but holding some of these only through a department-limited role: can't hand them out unlimited.
  if (!actor.scope) return role.permissions.every((p) => whole.has(p as Permission));
  return within(role.scopePositionIds, actor.scope.positionIds) && within(role.scopeFacilityIds, actor.scope.facilityIds);
}

// ------------------------------------------------------- Create / change / remove

export const customRoleBody = z.object({
  name: z.string().trim().min(2).max(60),
  nameFr: z.string().trim().max(60).nullable().optional(),
  description: z.string().trim().max(200).nullable().optional(),
  // Room for every capability in the catalogue, however it grows.
  permissions: z.array(z.string()).min(1).max(500),
  scopePositionIds: z.array(z.string().uuid()).max(2000).optional(),
  scopeFacilityIds: z.array(z.string().uuid()).max(2000).optional(),
  scopeDepartmentIds: z.array(z.string().uuid()).max(2000).optional(),
});
export type CustomRoleInput = z.infer<typeof customRoleBody>;

type StoredRole = { permissions: string[]; scopePositionIds: string[]; scopeFacilityIds: string[]; scopeDepartmentIds?: string[] };

/** Each department's positions, for turning a department-limited role into its positions. */
export async function departmentPositions(tx: Tx): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  for (const p of await tx.position.findMany({ where: { departmentId: { not: null } }, select: { id: true, departmentId: true } })) map.set(p.departmentId!, [...(map.get(p.departmentId!) ?? []), p.id]);
  return map;
}

/** A role's reach as positions: its own positions plus every position in its departments. */
export function effective(role: StoredRole, departments: Map<string, string[]>) {
  const fromDepartments = (role.scopeDepartmentIds ?? []).flatMap((d) => departments.get(d) ?? []);
  return { permissions: role.permissions, scopePositionIds: [...new Set([...role.scopePositionIds, ...fromDepartments])], scopeFacilityIds: role.scopeFacilityIds };
}

export async function saveCustomRole(tx: Tx, tenantId: string, id: string | null, body: CustomRoleInput, actor: RoleActor | null = null) {
  const bad = body.permissions.filter((p) => !isAllowedCustomPermission(p));
  if (bad.length) throw new HttpError(400, 'PERMISSION_NOT_ALLOWED', `A custom role can't include: ${bad.join(', ')}.`, { permissions: bad });
  // Saved with what each capability needs, and checked as saved: the giver must hold those too.
  body = { ...body, permissions: withNeeds(body.permissions as Permission[]) };
  const scopePositionIds = [...new Set(body.scopePositionIds ?? [])];
  const scopeFacilityIds = [...new Set(body.scopeFacilityIds ?? [])];
  const scopeDepartmentIds = [...new Set(body.scopeDepartmentIds ?? [])];
  if ((await tx.department.count({ where: { id: { in: scopeDepartmentIds } } })) !== scopeDepartmentIds.length) throw new HttpError(400, 'UNKNOWN_DEPARTMENT', 'Unknown department.');
  if ((await tx.position.count({ where: { id: { in: scopePositionIds } } })) !== scopePositionIds.length) throw new HttpError(400, 'UNKNOWN_POSITION', 'Unknown position.');
  if ((await tx.facility.count({ where: { id: { in: scopeFacilityIds } } })) !== scopeFacilityIds.length) throw new HttpError(400, 'UNKNOWN_FACILITY', 'Unknown facility.');
  const departments = await departmentPositions(tx);
  const proposed = effective({ permissions: body.permissions, scopePositionIds, scopeFacilityIds, scopeDepartmentIds }, departments);
  if (scopeDepartmentIds.length && actor?.scope && !proposed.scopePositionIds.length) throw forbidden('Those departments have no positions yet.');
  if (!covers(actor, proposed)) throw forbidden('You can only give a role capabilities you have yourself, within your own department.');
  if (id) {
    const existing = await tx.customRole.findUnique({ where: { id } });
    if (existing && !covers(actor, effective(existing, departments))) throw forbidden('This role has capabilities or a department beyond yours.');
  }
  const clash = await tx.customRole.findFirst({ where: { name: { equals: body.name, mode: 'insensitive' }, ...(id ? { id: { not: id } } : {}) } });
  if (clash) throw conflict('ROLE_EXISTS', 'There is already a role with that name.');
  const data = { name: body.name, nameFr: body.nameFr ?? null, description: body.description ?? null, permissions: [...new Set(body.permissions)], scopePositionIds, scopeFacilityIds, scopeDepartmentIds };
  if (id) {
    if (!(await tx.customRole.findUnique({ where: { id } }))) throw notFound('Role');
    await tx.customRole.update({ where: { id }, data });
  }
  const role = id ? await tx.customRole.findUniqueOrThrow({ where: { id } }) : await tx.customRole.create({ data: { ...data, tenantId } });
  await forgetCustomPermissions(tenantId, tx);
  return role;
}

export async function deleteCustomRole(tx: Tx, tenantId: string, id: string, actor: RoleActor | null = null) {
  const existing = await tx.customRole.findUnique({ where: { id } });
  if (existing && !covers(actor, effective(existing, await departmentPositions(tx)))) throw forbidden('This role has capabilities or a department beyond yours.');
  const gone = await tx.customRole.deleteMany({ where: { id } });
  if (!gone.count) throw notFound('Role');
  await forgetCustomPermissions(tenantId, tx);
}

export async function listCustomRoles(tx: Tx) {
  const roles = await tx.customRole.findMany({ include: { _count: { select: { members: true } } }, orderBy: { name: 'asc' } });
  const departments = await departmentPositions(tx);
  return roles.map((r) => ({ id: r.id, name: r.name, nameFr: r.nameFr, description: r.description, permissions: r.permissions, scopePositionIds: r.scopePositionIds, scopeFacilityIds: r.scopeFacilityIds, scopeDepartmentIds: r.scopeDepartmentIds, reach: effective(r, departments), members: r._count.members }));
}

/**
 * Replaces a person's custom roles; ids must be this organization's roles (row-level security hides others).
 * A manager only adds or removes roles they could grant; others the person holds are kept.
 *
 * The person's row is locked first: UserCustomRole doesn't refer to it, so nothing else would hold off
 * what depends on their roles meanwhile (a second change of them, or the operator lifting their Union
 * Hub suspension, scripts/union-admin.mjs). The person before the roles, as in a change of their record.
 */
export async function setUserCustomRoles(tx: Tx, tenantId: string, userId: string, ids: string[], actor: RoleActor | null = null) {
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
  const unique = [...new Set(ids)];
  const wanted = await tx.customRole.findMany({ where: { id: { in: unique } } });
  if (wanted.length !== unique.length) throw new HttpError(400, 'UNKNOWN_ROLE', 'Unknown role.');
  const held = await tx.userCustomRole.findMany({ where: { userId }, include: { customRole: true } });
  const departments = await departmentPositions(tx);
  const kept = held.filter((h) => !covers(actor, effective(h.customRole, departments))).map((h) => h.customRoleId);
  const added = wanted.filter((r) => !held.some((h) => h.customRoleId === r.id));
  if (added.some((r) => !covers(actor, effective(r, departments)))) throw forbidden('You can only give roles with capabilities you have yourself, within your own department.');
  const final = [...new Set([...unique, ...kept])];
  await tx.userCustomRole.deleteMany({ where: { userId } });
  if (final.length) await tx.userCustomRole.createMany({ data: final.map((customRoleId) => ({ tenantId, userId, customRoleId })) });
  await forgetCustomPermissions(tenantId, tx);
}

/**
 * Whether a person may still use the app (active, not restricted), and their sessions version: an
 * access token carrying an older one was issued before their sessions were last ended.
 * Cached 30 s; HR changes and ended sessions clear it.
 */
type SessionState = { at: number; ok: boolean; version: number };
const active = new Map<string, SessionState>();
export async function sessionState(tenantId: string, userId: string): Promise<SessionState> {
  const hit = active.get(userId);
  if (hit && Date.now() - hit.at < 30_000) return hit;
  return activeFlight.run(userId, async () => {
    const gen = activeFlight.generation;
    const u = await withTenant(tenantId, (tx) => tx.user.findUnique({ where: { id: userId }, select: { status: true, processingRestrictedAt: true, anonymizedAt: true, sessionsVersion: true } }));
    const state = { at: Date.now(), ok: !!u && u.status === 'ACTIVE' && !u.processingRestrictedAt && !u.anonymizedAt, version: u?.sessionsVersion ?? 0 };
    if (activeFlight.fresh(gen)) active.set(userId, state);
    return state;
  });
}
export async function stillActive(tenantId: string, userId: string): Promise<boolean> {
  return (await sessionState(tenantId, userId)).ok;
}
const activeFlight = singleFlight<SessionState>();
export function forgetActive(userId?: string): void {
  activeFlight.forget(userId);
  if (userId) active.delete(userId);
  else active.clear();
}
/** forgetActive in every API process, once a person's sessions were ended (the key is the person's id). */
export const forgetSessions = sharedForget('sessions', (userId) => forgetActive(userId));
