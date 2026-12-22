/**
 * Who is asking and what they may do: requireAuth builds the AuthContext (roles, permissions after
 * feature switches and overrides, department scope), and the require* guards check it per route.
 */
import type { AccessRole } from '../generated/prisma/client.js';
import type { NextFunction, Request, Response } from 'express';
import { HttpError, forbidden } from '../lib/errors.js';
import type { Permission } from './permissions.js';
import { type SsoStrength, verifyAccessToken } from './tokens.js';
import { deviceLabel } from './deviceLabel.js';
import { admitSession, placesTaken } from './sessionCount.js';
import { ADMIN_LIMITS, type SessionLimits, STAFF_LIMITS, idleMsOf, useSession } from './sessions.js';
import { CUSTOM_ROLE_PERMISSIONS, type Scope, customAccess, scopeOf, sessionState, stillActive, wholeOrganizationPermissions } from '../services/people/customRoles.js';
import { managedScope } from '../services/people/departments.js';
import { type FeatureKey, tenantFeatures, tenantSettings, withoutDisabled } from '../services/platform/features.js';
import { permissionsWithOverrides } from '../services/platform/roleOverrides.js';
import { type Module, allowedWhileSuspended, hasModule } from '../services/billing/entitlements.js';
import { SETUP_PERMISSIONS, supportStillAllowed } from '../services/platform/support.js';
import { audit, withTenant } from '../lib/db.js';
import { CREDENTIAL_EXPIRED_HEADER, IDLE_HEADER } from '../lib/unionAccess.js';
import { canonicalPath, routedPath } from '../lib/canonicalPath.js';

export interface AuthContext {
  userId: string;
  tenantId: string;
  roles: AccessRole[];
  permissions: Set<Permission>;
  /** Last time the person proved who they are (password or passkey), if known. */
  authenticatedAt: Date | null;
  /** This session proved a second factor (a passkey, or a code by email or text). */
  mfa: boolean;
  /** The city requires a second factor for one of this person's access levels, and this session hasn't given one. */
  mfaPending: boolean;
  /**
   * Signed in by single sign-on without the proof this person's powers need (ssoNeedsPasskey):
   * judged on every request, so it also catches powers given after sign-in. The second factor is
   * then owed whatever the city's settings, and only a passkey gives it.
   */
  passkeyRequired: boolean;
  /** This session proved a passkey (or, under single sign-on, the provider's phishing-resistant equivalent). */
  passkey?: boolean;
  /** Every staff role in this organization needs a passkey (D-38), and a code is never the factor. */
  passkeyEveryone?: boolean;
  /** A code was confirmed in this session but no passkey: under passkeyEveryone, enough only to set up a first passkey. */
  codeConfirmed?: boolean;
  /** What single sign-on proved, if this is an SSO session no passkey has confirmed yet ('legacy': open at the release). */
  ssoStrength?: SsoStrength;
  /** This sign-in (UserSession): how long it has lasted, when it was last used, and the limits it's held to. */
  session?: { id: string; startedAt: Date; lastActiveAt: Date; limits: SessionLimits };
  /** The sessions version the access token carries (User.sessionsVersion); a re-issued token keeps it. */
  sessionsVersion?: number;
  /** Where supervisory capabilities reach: null = the whole organization, else a department. */
  scope: Scope;
  /** The permissions held for the whole organization (empty when scope isn't null): requireWholeOrganization. */
  wholeOrg: ReadonlySet<Permission>;
  /** An FH support visit (read-only, with the organization's consent). */
  support?: { sessionId: string; level: 'SETUP' | 'FULL'; endsAt: Date; adminId: string };
}

/** What someone who still owes a second factor may reach: enough to give it (a passkey or a code), or set up a passkey. */
const MFA_EXEMPT = [/^\/api\/me(\/session)?$/, /^\/api\/me\/passkeys(\/|$)/, /^\/api\/auth\/passkey-reset$/, /^\/api\/auth\/passkeys$/, /^\/api\/auth\/step-up(\/|$)/, /^\/api\/auth\/mfa\/(options|code|code\/verify)$/];
/** Powers that need the same second factor as HR. */
export const ADMIN_LEVEL: ReadonlySet<string> = new Set<string>(['users.write', 'tenant.configure', 'payroll.approve', 'payroll.export', 'roles.manage', 'documents.manage', 'billing.manage', 'audit.read']);
/**
 * Powers that make a passkey mandatory: every manager- and admin-level permission, which includes
 * ADMIN_LEVEL. Decision 1 (2026-11-17) names admin, HR and payroll roles; managers and city admins
 * are pending the owner's confirmation (D-38 in SECURITY.md). The built-in HR_ADMIN and
 * AQUATIC_SUPERVISOR hold some; leads, staff, front desk and stewards don't.
 */
const PASSKEY_MANDATORY: ReadonlySet<string> = new Set<string>([...CUSTOM_ROLE_PERMISSIONS.manager, ...CUSTOM_ROLE_PERMISSIONS.admin, ...ADMIN_LEVEL]);
export const needsPasskey = (permissions: Iterable<string>) => [...permissions].some((p) => PASSKEY_MANDATORY.has(p));
export const isAdminLevel = (permissions: Iterable<string>) => [...permissions].some((p) => ADMIN_LEVEL.has(p));
/**
 * Whether a single sign-on with this proof still owes a passkey for these powers: always for weak
 * proof, and for admin-level powers unless the phishing-resistant sign-in was within 15 minutes.
 */
export function ssoNeedsPasskey(strength: SsoStrength, permissions: Iterable<string>, everyone = false): boolean {
  const perms = [...permissions];
  // Every city staff role needs a passkey (D-38): the provider's phishing-resistant proof stands in
  // for it for every role, under the same 15-minute rule for admin-level powers.
  if (!everyone && !needsPasskey(perms)) return false;
  if (strength === 'phr_fresh') return false;
  return !(strength === 'phr' && !isAdminLevel(perms));
}

/**
 * Never open to an FH support visit, whatever the organization allowed. Matched against the
 * canonical path (decoded, lower case, no trailing slash: lib/canonicalPath.ts), because routing
 * ignores case and decodes parameters; the raw URL let `/api/Users/…/documents` through.
 */
const SUPPORT_BLOCKED = [
  /^\/api\/me\/.+/, // the granting person's own pay, documents, discipline…
  // Incident narratives (some involve children), HR files, health, pay, people's messages and
  // whereabouts, who is leaving and why, applicants and payees.
  /^\/api\/(incidents|documents|accommodations|injury-claims|grievances|reviews|households|registrations|online-registrations|care\/checkins|people\/review|discipline|notifications|messages|messages-admin|expenses|lone-work|offboarding|leave|lieu|payees|benefits|training|time-off|applications|surveys-admin\/offboardings)(\/|$)/,
  /^\/api\/users\/[^/]+\/(documents|accommodations|case-file|discipline|records-export|records-export\.pdf|sin|reliability|conduct|conduct-notes|pay-profile|bank-accounts|salary|payroll-orders|pay-rates|emergency-contacts)(\/|$)/,
  /^\/api\/jobs\/[^/]+\/applications$/,
  /^\/api\/payroll\/(?!settings$|export-settings$).+/,
  /^\/api\/data-export(\/|$)/,
  // The union local's hub is never open to FH, whoever allowed the visit.
  /^\/api\/union(\/|$)/,
];
/** Whether an FH support visit may open this URL at all (nothing on the block list; a malformed escape never). */
export const supportMayOpen = (url: string) => {
  const path = canonicalPath(url);
  return path !== null && !SUPPORT_BLOCKED.some((r) => r.test(path));
};

/**
 * All a quick punch token opens (the owner's decision 2, D-33): the person's own punches and
 * working-alone check-ins, help included. Everything else needs a full sign-in. Matched against the
 * canonical path, with its method; no path here takes a parameter.
 */
const QUICK_ALLOWED: ReadonlySet<string> = new Set(['GET /api/quick/state', 'POST /api/timeclock/in', 'POST /api/timeclock/out', 'POST /api/me/lone-work/check-in', 'POST /api/me/lone-work/help']);
const QUICK_PERMISSIONS: ReadonlySet<string> = new Set(['timeclock.punch', 'lonework.self']);
export const quickMayOpen = (method: string, url: string) => QUICK_ALLOWED.has(`${method} ${canonicalPath(url)}`);

/** All a closed organization's administrators can reach: who they are, their passkeys or a sign-in code, the export, and its approval by a second person (or FH support as one). */
const CLOSED_EXPORT = /^\/api\/(me|me\/session|me\/passkeys(\/.*)?|auth\/passkeys|auth\/step-up(\/options)?|auth\/mfa\/(options|code|code\/verify)|(data-export|second-approvals|support-access)(\/.*)?)$/;
const mfaExempt = (url: string) => MFA_EXEMPT.some((r) => r.test(url.split('?')[0]!));

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
      /** Tenant resolved from the Host subdomain (set by resolveTenant). */
      tenantId?: string;
    }
  }
}

/** Verifies the Bearer access token and that it belongs to the subdomain's tenant. */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const header = req.header('authorization');
    if (!header?.startsWith('Bearer ')) throw new HttpError(401, 'UNAUTHENTICATED', 'Missing access token');
    const claims = await verifyAccessToken(header.slice(7)).catch((e: unknown) => {
      // Genuine but expired (jose checks the signature before the expiry): the app refreshes it, so
      // it doesn't spend the address's failure budget (lib/ipRateLimit.ts). Same answer either way.
      // The header tells the separate Union Hub the same (lib/unionAccess.ts); the client learns
      // nothing new: it holds the token.
      if ((e as { code?: unknown })?.code === 'ERR_JWT_EXPIRED') {
        res.locals.credentialExpired = true;
        res.setHeader(CREDENTIAL_EXPIRED_HEADER, '1');
      }
      throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid or expired access token');
    });
    if (claims.quick && !quickMayOpen(req.method, routedPath(req))) throw new HttpError(403, 'QUICK_ONLY', 'Sign in to open this. Quick punch covers punches and working-alone check-ins only.');
    if (req.tenantId && req.tenantId !== claims.tid) throw forbidden('Token does not belong to this organization');
    const [{ features, overrides, mfaRoles, passkeysRequired, billing, disabledAt, exportUntil }, custom, person, managed] = await Promise.all([tenantSettings(claims.tid), customAccess(claims.tid, claims.sub), sessionState(claims.tid, claims.sub), managedScope(claims.tid, claims.sub)]);
    // Terminated, deactivated or restricted people lose access at once, not when their token expires.
    if (!person.ok) throw new HttpError(401, 'ACCOUNT_INACTIVE', 'This account is no longer active.');
    // So do sessions ended by a password change, a passkey removal or a reset (SEC-31): a token from
    // before then carries an older version and stops working. The session that made the change
    // refreshes for a new one (a refresh reads the version under the same lock as the change).
    if ((claims.sv ?? 0) !== person.version) throw new HttpError(401, 'SESSION_ENDED', 'This session was signed out. Sign in again.');
    // Each role's permissions after the city's Dev console overrides, plus custom roles.
    const builtIn = permissionsWithOverrides(claims.roles, overrides);
    const granted = new Set([...builtIn, ...custom.perms]);
    // Closed by FH: a session still in hand stops working at once. After offboarding, the
    // organization's administrators keep only what they need to download their data.
    if (disabledAt) {
      const exportOnly = exportUntil && exportUntil > new Date() && granted.has('tenant.configure') && !claims.sup && CLOSED_EXPORT.test(req.originalUrl.split('?')[0]!);
      if (!exportOnly) throw new HttpError(403, 'ORG_DISABLED', 'This organization’s account is closed. Contact FlexcityHeadquarters.');
    }
    // Automatic sign-out: the session's own limits, the shorter ones for HR-level powers, judged on
    // every request. (A token without `sid` is from the version before this one and lasts 15 minutes
    // at most; support visits and quick punch have their own, shorter ends.)
    const limits = isAdminLevel(granted) ? ADMIN_LIMITS : STAFF_LIMITS;
    const times =
      claims.sid && !claims.sup && !claims.quick
        ? await useSession({ tenantId: claims.tid, userId: claims.sub, id: claims.sid, limits, idleMs: idleMsOf(req.header(IDLE_HEADER)) }).catch((e: unknown) => {
            // Signed in properly and out by time: like an expired token, not a failure of this address.
            if (e instanceof HttpError && e.status === 401) {
              res.locals.credentialExpired = true;
              res.setHeader(CREDENTIAL_EXPIRED_HEADER, '1');
            }
            throw e;
          })
        : null;
    const permissions = withoutDisabled(granted, features);
    // Single sign-on without the proof these powers need never counts as the second factor, whenever
    // the powers were given: checked here, not once at sign-in.
    // Every city staff role needs a passkey (D-38; not FH support visits, the Dev console or the
    // kiosk): a code no longer counts, and single sign-on counts only with phishing-resistant proof.
    const everyone = passkeysRequired && !claims.sup && !claims.quick;
    const passkeyRequired = claims.sso ? ssoNeedsPasskey(claims.sso, permissions, everyone) : everyone && claims.pk !== true;
    const mfa = (claims.mfa === true || claims.pk === true) && !passkeyRequired;
    // A second factor follows the access, not just the role's name: when the city requires it for HR,
    // anyone holding HR-level powers through a custom role needs it too.
    const adminLike = mfaRoles.includes('HR_ADMIN') && [...granted].some((p) => ADMIN_LEVEL.has(p));
    const factorOwed = !mfa && (passkeyRequired || claims.roles.some((r) => mfaRoles.includes(r)) || adminLike);
    // A new sign-in takes one of the person's places once it owes nothing else; with none free, it
    // owes a second factor whatever its role, and giving it ends the oldest one.
    const noPlace = !!times && !times.admittedAt && !factorOwed && !(await admitSession({ tenantId: claims.tid, userId: claims.sub, id: claims.sid!, limits, proven: mfa, device: deviceLabel(req.header('user-agent')) }));
    const mfaPending = factorOwed || noPlace;
    const scope = scopeOf(builtIn, custom, { roles: claims.roles, managed });
    req.auth = {
      userId: claims.sub,
      tenantId: claims.tid,
      roles: claims.roles,
      permissions,
      authenticatedAt: claims.aat ? new Date(claims.aat * 1000) : null,
      mfa,
      mfaPending,
      passkeyRequired,
      passkey: claims.pk === true || (!!claims.sso && !passkeyRequired),
      passkeyEveryone: everyone,
      codeConfirmed: claims.mfa === true && claims.pk !== true && !claims.sso,
      ...(claims.sso ? { ssoStrength: claims.sso } : {}),
      ...(times ? { session: { id: claims.sid!, startedAt: times.startedAt, lastActiveAt: times.lastActiveAt, limits } } : {}),
      sessionsVersion: claims.sv ?? 0,
      scope,
      wholeOrg: wholeOrganizationPermissions(builtIn, custom, scope, claims.roles),
    };
    // Quick punch: confirmed with a passkey or the kiosk PIN for these few routes, so no second factor is owed.
    if (claims.quick) {
      req.auth.mfaPending = false;
      req.auth.permissions = new Set([...permissions].filter((p) => QUICK_PERMISSIONS.has(p)));
      req.auth.wholeOrg = new Set();
    }
    // FH support, with the organization's consent: read-only, what the grant allows, every page logged.
    if (claims.sup) {
      const allowed = await supportStillAllowed(claims.tid, claims.sup);
      if (!allowed) throw new HttpError(401, 'SUPPORT_ENDED', 'This support visit has ended or the organization withdrew its permission.');
      req.auth.support = { sessionId: claims.sup, level: allowed.level, endsAt: allowed.endsAt, adminId: allowed.adminId };
      req.auth.mfaPending = false;
      if (allowed.level === 'SETUP') req.auth.permissions = new Set([...req.auth.permissions].filter((p) => SETUP_PERMISSIONS.includes(p)));
      // Logged first, so attempts that are refused are on record too.
      await withTenant(claims.tid, (tx) => audit(tx, { tenantId: claims.tid, actorId: null, action: 'support.view', entity: 'SupportSession', entityId: claims.sup!, after: { method: req.method, path: routedPath(req) } }));
      if (req.method !== 'GET' && !req.originalUrl.startsWith('/api/auth/logout')) throw new HttpError(403, 'SUPPORT_READ_ONLY', 'FH support can look, not change anything.');
      // The union hub and individual sensitive records are never open, at any level: support helps
      // with setup and schedules, it doesn't read narratives, health or HR files, children's
      // details, SINs, messages, union threads or anyone's own pages.
      if (!supportMayOpen(routedPath(req))) throw new HttpError(403, 'SUPPORT_NOT_RECORDS', 'Individual records aren’t part of support access.');
      req.auth.permissions.delete('union.hub');
    }
    // Unpaid past the grace period: read-only, except safety work, clocking and paying.
    if (billing.stage === 'suspended' && !allowedWhileSuspended(req.method, req.originalUrl)) {
      throw new HttpError(402, 'ACCOUNT_SUSPENDED', 'Your organization’s account is read-only until the overdue balance is paid.');
    }
    // Said before they confirm, whatever made the second factor due: it ends their oldest sign-in.
    const taken = noPlace || (mfaPending && !!times && !times.admittedAt && !mfaExempt(req.originalUrl) && (await placesTaken({ tenantId: claims.tid, userId: claims.sub, id: claims.sid!, limits })));
    if (taken && !mfaExempt(req.originalUrl)) throw new HttpError(403, 'MFA_REQUIRED', 'You’re already signed in on as many devices as allowed. Confirm it’s you to sign in here instead; the oldest one is signed out.', { sessions: limits.sessions });
    if (mfaPending && !claims.quick && !mfaExempt(req.originalUrl)) throw new HttpError(403, 'MFA_REQUIRED', 'Your organization requires a second factor for this account. Confirm with your passkey or a sign-in code to continue.');
    next();
  } catch (e) {
    next(e);
  }
}

export function requirePermission(...perms: Permission[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const auth = req.auth;
    if (!auth) return next(new HttpError(401, 'UNAUTHENTICATED', 'Not signed in'));
    if (!perms.every((p) => auth.permissions.has(p))) return next(forbidden());
    next();
  };
}

/**
 * Organization-wide settings and data (sign-in rules, pay codes, the data export, departments,
 * benefits plans, policies…) are only for people whose access isn't limited to a department.
 * A department-limited holder of the same permission gets 403 WHOLE_ORGANIZATION_ONLY.
 */
export const holdsForWholeOrganization = (a: AuthContext, perm: Permission) => !a.scope && a.permissions.has(perm) && a.wholeOrg.has(perm);

/**
 * Decided per capability: the person holds `perm` for the whole organization, from a built-in role
 * or a custom role with no department limit (customRoles.ts wholeOrganizationPermissions).
 */
export function assertWholeOrganization(a: AuthContext, perm: Permission) {
  if (!holdsForWholeOrganization(a, perm)) throw new HttpError(403, 'WHOLE_ORGANIZATION_ONLY', 'This is set for the whole organization, by someone whose access isn’t limited to a department.');
}

/** Route guard form of assertWholeOrganization, used after requirePermission(perm). */
export function requireWholeOrganization(perm: Permission) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const a = req.auth;
    if (!a) return next(new HttpError(401, 'UNAUTHENTICATED', 'Not signed in'));
    next(holdsForWholeOrganization(a, perm) ? undefined : new HttpError(403, 'WHOLE_ORGANIZATION_ONLY', 'This is set for the whole organization, by someone whose access isn’t limited to a department.'));
  };
}

export function authOf(req: Request): AuthContext {
  if (!req.auth) throw new HttpError(401, 'UNAUTHENTICATED', 'Not signed in');
  return req.auth;
}

/** Refuses a route while the organization has the feature switched off. */
/** A setting the plan must include (single sign-on, the bank connection): 403 PLAN_REQUIRED otherwise. */
export function requireModule(module: Module) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const tenantId = req.auth?.tenantId ?? req.tenantId;
      if (!tenantId) throw new HttpError(401, 'UNAUTHENTICATED', 'Not signed in');
      if (!hasModule((await tenantSettings(tenantId)).billing, module)) throw new HttpError(403, 'PLAN_REQUIRED', 'Your plan doesn’t include this. See Billing to add it.', { module });
      next();
    } catch (e) {
      next(e);
    }
  };
}

export function requireFeature(feature: FeatureKey) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const tenantId = req.auth?.tenantId ?? req.tenantId;
      if (!tenantId) throw new HttpError(401, 'UNAUTHENTICATED', 'Not signed in');
      if (!(await tenantFeatures(tenantId))[feature]) throw new HttpError(404, 'FEATURE_OFF', 'This feature is switched off for your organization.');
      next();
    } catch (e) {
      next(e);
    }
  };
}

export const RECENT_AUTH_MS = 10 * 60_000;

/**
 * Sensitive actions need the person to have proved who they are in the last
 * 10 minutes. Otherwise the app asks for their passkey (Face ID, fingerprint,
 * Windows Hello) or password, then retries.
 */
export function requireRecentAuth(req: Request, _res: Response, next: NextFunction) {
  const at = req.auth?.authenticatedAt;
  if (!at || Date.now() - at.getTime() > RECENT_AUTH_MS) {
    return next(new HttpError(401, 'STEP_UP_REQUIRED', 'Confirm it’s you to continue.'));
  }
  next();
}

/**
 * A person's access as a request would see it (permissions after overrides, custom roles,
 * switched-off features, department scope), for work done on their behalf without a request:
 * scheduled reports. Null when they're no longer active.
 */
export async function accessOf(tenantId: string, userId: string, roles: AccessRole[]): Promise<AuthContext | null> {
  const [{ features, overrides }, custom, ok, managed] = await Promise.all([tenantSettings(tenantId), customAccess(tenantId, userId), stillActive(tenantId, userId), managedScope(tenantId, userId)]);
  if (!ok) return null;
  const builtIn = permissionsWithOverrides(roles, overrides);
  const scope = scopeOf(builtIn, custom, { roles, managed });
  return { userId, tenantId, roles, permissions: withoutDisabled(new Set([...builtIn, ...custom.perms]), features), authenticatedAt: null, mfa: false, mfaPending: false, passkeyRequired: false, scope, wholeOrg: wholeOrganizationPermissions(builtIn, custom, scope, roles) };
}

/** Whether every staff role in this organization needs a passkey (D-38): requireAuth's rule, for work done at sign-in. */
export const everyRoleNeedsPasskey = async (tenantId: string): Promise<boolean> => (await tenantSettings(tenantId)).passkeysRequired;

/**
 * Whether this session proved its second factor itself within the last few minutes, not only signed in
 * (a password step-up doesn't renew it). Where every role needs a passkey (D-38) that is a passkey: an
 * emailed or texted code is never the factor.
 */
export async function factorProvenRecently(tenantId: string, s: { mfaAt: Date | null; passkeyAt: Date | null }): Promise<boolean> {
  const at = (await everyRoleNeedsPasskey(tenantId)) ? s.passkeyAt : s.mfaAt;
  return !!at && Date.now() - at.getTime() <= RECENT_AUTH_MS;
}
