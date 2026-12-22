/**
 * Built-in role checks that code outside src/auth/ asks for by what they mean, not by role name
 * (test/unit/roleLiterals.test.ts keeps role names here).
 */

/** An HR administrator, possibly limited to some departments: may send passkey resets (D-35). */
export const isHrAdmin = (roles: readonly string[]) => roles.includes('HR_ADMIN');

/** The same as a database filter on people. */
export const hrAdminFilter = { roles: { has: 'HR_ADMIN' as const } };

/** An HR administrator for the whole organization: the built-in role, with no department limit. */
export const isWholeOrgHrAdmin = (a: { roles: readonly string[]; scope?: unknown }) => a.roles.includes('HR_ADMIN') && !a.scope;

/**
 * Accounts whose sign-in email or status only a whole-organization HR administrator may change:
 * HR administrators and union stewards (SEC-01, SEC-12).
 */
export const hasProtectedSignIn = (roles: readonly string[]) => roles.includes('HR_ADMIN') || roles.includes('UNION_STEWARD');

/** Only the general staff roles: no supervisory, HR, union or desk role. */
export const hasOnlyBasicRoles = (roles: readonly string[]) => roles.every((r) => r === 'EMPLOYEE' || r === 'STAFF');
