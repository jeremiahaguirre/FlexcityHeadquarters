/**
 * The built-in roles a staff import (services/platform/staffImport.ts) gives or refuses, kept here
 * with the other role decisions (test/unit/roleLiterals.test.ts). No runtime imports: staffImport.ts
 * is also bundled into the web app (the demo's import preview).
 */
import type { AccessRole } from '../services/platform/staffImport.js';

/** The built-in roles named for aquatics. */
export const POOL_ROLES: ReadonlySet<AccessRole> = new Set<AccessRole>(['AQUATIC_SUPERVISOR', 'HEAD_LIFEGUARD', 'STAFF']);

/** A general employee: what "staff" means outside aquatics. */
export const GENERAL_ROLE: AccessRole = 'EMPLOYEE';

/** Nothing given → lifeguard/instructor in aquatics, a general employee elsewhere; only the organization's own roles → general employee underneath. */
export const defaultImportRole = (aquatic: boolean, hasCustomRoles: boolean): AccessRole => (hasCustomRoles || !aquatic ? GENERAL_ROLE : 'STAFF');
