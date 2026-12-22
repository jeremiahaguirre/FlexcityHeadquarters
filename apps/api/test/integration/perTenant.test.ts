/**
 * The worker's round over every organization (lib/perTenant.ts): one organization's failure rolls back
 * only its own work, the ones after it still run, and the job is still reported as failed (review of #172).
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { type Tx } from '../../src/lib/db.js';
import { resetErrorReporter, sent } from '../../src/lib/errorReporter.js';
import { captureJobError, eachTenant, perTenant, TenantFailures } from '../../src/lib/perTenant.js';
import { app as appDb, owner, seedTenant } from './fixtures.js';

const ids: string[] = [];
beforeAll(async () => {
  for (const sub of ['round-a', 'round-b', 'round-c']) ids.push((await seedTenant(sub, 0)).tenant.id);
});
beforeEach(() => resetErrorReporter());
afterAll(async () => {
  await appDb.$disconnect();
  await owner.$disconnect();
});

/** Leaves a mark in each organization, then fails in those of `failing`. */
const round = (failing: string[], seen: string[]) => async (tx: Tx) => {
  const { id } = await tx.tenant.findFirstOrThrow({ select: { id: true } });
  seen.push(id);
  await tx.tenant.update({ where: { id }, data: { name: `Marked ${id}` } });
  if (failing.includes(id)) throw new Error(failing[0] === id ? 'a timeout' : 'a bad row');
  return 1;
};
const marked = async () => (await owner.tenant.findMany({ where: { id: { in: ids }, name: { startsWith: 'Marked' } }, select: { id: true } })).map((t) => t.id).sort();

it('runs every organization although some fail, keeps the others’ work, then fails with each error', async () => {
  // In the order the round takes them, so the first of them is followed by others.
  const order: string[] = [];
  await perTenant(async (tx) => (order.push((await tx.tenant.findFirstOrThrow({ select: { id: true } })).id), 0));
  const mine = order.filter((id) => ids.includes(id));
  expect(mine).toHaveLength(3);
  const failing = [mine[0]!, mine[1]!];

  const seen: string[] = [];
  const err = await perTenant(round(failing, seen)).then(() => null, (e: unknown) => e);
  expect(seen).toEqual(order);
  expect(await marked()).toEqual([mine[2]]);
  expect(err).toBeInstanceOf(TenantFailures);
  expect((err as TenantFailures).failures.map((f) => f.tenantId)).toEqual(failing);

  // The job's report: one per organization, naming the job and the organization, and all of them in the log.
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const before = sent.length;
  captureJobError('retention', err);
  const logged = quiet.mock.calls.map((c) => String(c[0]));
  quiet.mockRestore();
  expect(logged[0]).toBe(`[job] retention: Failed for 2 of ${order.length} organizations: ${failing.join(', ')}`);
  expect(sent.slice(before).map((r) => [r.tags.job, r.tags.tenant_id])).toEqual(failing.map((id) => ['retention', id]));
});

it('returns the sum when none fails', async () => {
  const seen: string[] = [];
  expect(await perTenant(round([], seen))).toBe(seen.length);
  expect(await marked()).toEqual([...ids].sort());
});

it('reports any other error of a job as before', () => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const before = sent.length;
  captureJobError('email', new Error('no mail'));
  quiet.mockRestore();
  expect(sent.slice(before).map((r) => [r.tags.job, r.tags.tenant_id, r.exception.values[0]!.value])).toEqual([['email', undefined, 'no mail']]);
});

it('a job with transactions of its own goes on after a failure the same way', async () => {
  const seen: string[] = [];
  const err = await eachTenant(async (id) => {
    seen.push(id);
    if (id === ids[0]) throw new Error('stopped');
    return 1;
  }).then(() => null, (e: unknown) => e);
  expect(seen).toEqual(expect.arrayContaining(ids));
  expect((err as TenantFailures).failures.map((f) => f.tenantId)).toEqual([ids[0]]);
});
