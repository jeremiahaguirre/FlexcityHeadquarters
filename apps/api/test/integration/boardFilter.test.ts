import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const server = createApp();
const SUB = 'boardfilter';
let t: Awaited<ReturnType<typeof seedTenant>>;
const tok = { guard: '', other: '', sup: '' };
const ids = { lifeguard: '', water: '', own: '' };
const get = (token: string) => request(server).get('/api/shiftboard/offers').set('x-tenant-subdomain', SUB).auth(token, { type: 'bearer' });

beforeAll(async () => {
  t = await seedTenant(SUB, 2);
  const now = Math.floor(Date.now() / 1000);
  tok.guard = await signAccessToken({ sub: t.users[0]!.id, tid: t.tenant.id, roles: ['STAFF'], aat: now });
  tok.other = await signAccessToken({ sub: t.users[1]!.id, tid: t.tenant.id, roles: ['STAFF'], aat: now });
  const sup = await owner.user.create({ data: { tenantId: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'], employmentStatus: 'FULL_TIME', firstName: 'Sue', lastName: 'Pervisor', email: `sup@${SUB}.test` } });
  tok.sup = await signAccessToken({ sub: sup.id, tid: t.tenant.id, roles: ['AQUATIC_SUPERVISOR'], aat: now });
  const water = await owner.position.create({ data: { tenantId: t.tenant.id, name: 'Water Works operator' } });
  const at = (days: number) => new Date(Date.now() + days * 86_400_000);
  const shift = (positionId: string, userId: string | null, days: number) =>
    owner.shift.create({ data: { tenantId: t.tenant.id, facilityId: t.facility.id, positionId, userId, status: 'PUBLISHED', startsAt: at(days), endsAt: new Date(at(days).getTime() + 4 * 3_600_000) } });
  const offer = async (shiftId: string, source: 'OPEN_SHIFT' | 'SWAP', postedById: string | null) =>
    (await owner.shiftOffer.create({ data: { tenantId: t.tenant.id, shiftId, source, status: 'OPEN', postedById } })).id;
  ids.lifeguard = await offer((await shift(t.position.id, null, 3)).id, 'OPEN_SHIFT', sup.id);
  ids.water = await offer((await shift(water.id, null, 3)).id, 'OPEN_SHIFT', sup.id);
  ids.own = await offer((await shift(t.position.id, t.users[0]!.id, 4)).id, 'SWAP', t.users[0]!.id);
});
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

describe('what the shift board shows', () => {
  it('staff see shifts in the positions they hold, not other departments’ and not their own give-aways', async () => {
    const mine = (await get(tok.guard)).body.map((o: { id: string }) => o.id);
    expect(mine).toContain(ids.lifeguard);
    expect(mine).not.toContain(ids.water);
    expect(mine).not.toContain(ids.own);
    // A coworker in the same position sees the give-away.
    expect((await get(tok.other)).body.map((o: { id: string }) => o.id)).toEqual(expect.arrayContaining([ids.lifeguard, ids.own]));
  });

  it('a supervisor who posts open shifts sees every offer in their scope, to manage the board', async () => {
    expect((await get(tok.sup)).body.map((o: { id: string }) => o.id)).toEqual(expect.arrayContaining([ids.lifeguard, ids.water, ids.own]));
  });
});
