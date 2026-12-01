/**
 * The organization lookup by subdomain can't be grown by anonymous requests (SEC-16): host names
 * that can't be a subdomain aren't looked up, and only organizations that exist are kept.
 */
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { forgetTenantLookup, lookupTenant, tenantLookupSize } from '../../src/routes/context.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
let t: Awaited<ReturnType<typeof seedTenant>>;

beforeAll(async () => {
  t = await seedTenant('lookupcity', 0);
  await forgetTenantLookup();
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('the organization lookup (SEC-16)', () => {
  it('keeps nothing for host names that aren’t organizations, however many arrive', async () => {
    const before = tenantLookupSize();
    // Not a subdomain at all: far too long, or characters a DNS label can't have.
    expect(await lookupTenant('x'.repeat(15_000))).toBeNull();
    expect(await lookupTenant('bad_name!')).toBeNull();
    // Shaped like one, but no organization has it: still not kept.
    for (let i = 0; i < 50; i++) expect(await lookupTenant(`nobody-${randomBytes(6).toString('hex')}`)).toBeNull();
    expect(tenantLookupSize()).toBe(before);
    // Over HTTP too: the public page answers 404 and nothing is kept.
    const r = await request(server).get('/api/public/tenant').set('x-tenant-subdomain', `${'y'.repeat(5000)}`);
    expect(r.status).toBe(404);
    expect(tenantLookupSize()).toBe(before);
  });

  it('still finds and keeps a real organization', async () => {
    const before = tenantLookupSize();
    expect((await lookupTenant('lookupcity'))?.id).toBe(t.tenant.id);
    expect(tenantLookupSize()).toBe(before + 1);
    expect((await request(server).get('/api/public/tenant').set('x-tenant-subdomain', 'lookupcity')).status).toBe(200);
  });
});
