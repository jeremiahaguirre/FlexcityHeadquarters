/**
 * Shared route plumbing: which organization a request is for (from its subdomain), the encryption
 * key provider, and h(), which passes async errors to the error handler.
 */
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { db } from '../lib/db.js';
import { HttpError, notFound } from '../lib/errors.js';
import { LocalKeyProvider, AwsKmsKeyProvider, type KeyProvider } from '../services/crypto/envelope.js';
import { awsKms } from '../services/crypto/awsKms.js';
import { sharedForget } from '../lib/cacheBus.js';

export interface PublicTenant {
  disabledAt?: Date | null;
  exportUntil?: Date | null;
  id: string;
  name: string;
  logoUrl: string | null;
  themeColors: Record<string, string>;
  defaultLocale: string;
}

/**
 * Organizations found by subdomain, for a minute. Only ones that exist are kept, so anonymous
 * requests for made-up host names can't grow it (SEC-16); the cap is a backstop.
 */
const cache = new Map<string, { at: number; tenant: PublicTenant }>();
const TTL_MS = 60_000;
const MAX_CACHED = 5_000;

/** A subdomain worth looking up: one DNS label, at most 63 lowercase letters, digits or hyphens. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const isSubdomainLabel = (s: string) => LABEL.test(s);

export async function lookupTenant(subdomain: string): Promise<PublicTenant | null> {
  if (!isSubdomainLabel(subdomain)) return null;
  const hit = cache.get(subdomain);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.tenant;
  const rows = await db().$queryRaw<PublicTenant[]>`SELECT * FROM public_tenant_by_subdomain(${subdomain})`;
  const tenant = rows[0] ?? null;
  if (!tenant) {
    cache.delete(subdomain);
    return null;
  }
  // The oldest entry goes first once the cap is reached (a Map keeps insertion order).
  cache.delete(subdomain);
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  cache.set(subdomain, { at: Date.now(), tenant });
  return tenant;
}

/** How many lookups are kept (tests). */
export const tenantLookupSize = () => cache.size;

/** Branding changed (e.g. from the Dev console): look it up again next time. */
export const forgetTenantLookup = sharedForget('tenantLookup', () => {
  cache.clear();
  names = null;
});

let names: { at: number; rows: Array<{ name: string; subdomain: string }> } | null = null;
/** Every city's name and subdomain, for the password rules (auth/commonPasswords.ts), kept for a minute. */
export async function tenantNames(): Promise<Array<{ name: string; subdomain: string }>> {
  if (!names || Date.now() - names.at >= TTL_MS) names = { at: Date.now(), rows: await db().$queryRaw`SELECT * FROM all_tenant_names()` };
  return names.rows;
}

/** Resolves the tenant from the Host subdomain (kelowna.flexcity.ca → "kelowna"). */
export function subdomainOf(req: Request): string | null {
  const devHeader = config().NODE_ENV !== 'production' ? req.header('x-tenant-subdomain') : undefined;
  if (devHeader) return isSubdomainLabel(devHeader) ? devHeader : null;
  const host = (req.hostname || '').toLowerCase();
  const root = config().ROOT_DOMAIN.toLowerCase();
  if (!host.endsWith(`.${root}`)) return null;
  const sub = host.slice(0, -(root.length + 1));
  // One DNS label only: anything else can't be an organization's subdomain (SEC-16).
  return isSubdomainLabel(sub) ? sub : null;
}

/**
 * What a closed organization's administrators still need to reach their data export: sign-in, who
 * they are, their passkeys, the export and its approval by a second person (or FH support as one). requireAuth then admits only administrators to the rest.
 */
const CLOSED_OK = /^\/(public\/tenant|auth\/(login|refresh|logout|forgot|reset|passkeys?|passkey\/options|step-up(\/options)?|mfa\/(options|code|code\/verify)|sso\/.+)|me|me\/passkeys(\/.*)?|(data-export|second-approvals|support-access)(\/.*)?)$/;
export const exportWindowOpen = (until: Date | string | null | undefined) => !!until && new Date(until) > new Date();

export async function resolveTenant(req: Request, _res: Response, next: NextFunction) {
  try {
    const sub = subdomainOf(req);
    if (!sub) throw notFound('Organization');
    const tenant = await lookupTenant(sub);
    if (!tenant) throw notFound('Organization');
    // Closed by FH (unpaid for good, or offboarded): nothing opens, not even sign-in, except that
    // after offboarding its administrators may sign in to download their data until the export window ends.
    if (tenant.disabledAt && !(exportWindowOpen(tenant.exportUntil) && CLOSED_OK.test(req.path))) {
      throw new HttpError(403, 'ORG_DISABLED', 'This organization’s account is closed. Contact FlexcityHeadquarters.');
    }
    req.tenantId = tenant.id;
    next();
  } catch (e) {
    next(e);
  }
}

let keyProvider: KeyProvider | undefined;
export function keys(): KeyProvider {
  if (!keyProvider) {
    const c = config();
    if (c.KMS_KEY_ARN) keyProvider = new AwsKmsKeyProvider(awsKms(c.AWS_REGION), c.KMS_REPLICA_REGION);
    else if (c.LOCAL_KEK_BASE64) keyProvider = new LocalKeyProvider(Buffer.from(c.LOCAL_KEK_BASE64, 'base64'));
    else throw new Error('No key provider configured (KMS_KEY_ARN or LOCAL_KEK_BASE64)');
  }
  return keyProvider;
}

/** KEK used for a tenant's records. Production: one KMS key (alias) per tenant. */
export function tenantKekId(tenantId: string): string {
  const c = config();
  return c.KMS_KEY_ARN ? `alias/flexcity-tenant-${tenantId}` : `local:${tenantId}`;
}

/** Wrap an async handler so rejections reach the error middleware. */
export const h =
  <R extends Request>(fn: (req: R, res: Response) => Promise<unknown>) =>
  (req: R, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
