/**
 * A background job's round over every organization (worker.ts), each in its own transaction.
 *
 * One organization's error doesn't stop the others: they are independent, and an organization that
 * fails every time (a timeout, a bad row) would otherwise keep the job from everyone after it. The
 * round still fails once it is through, with every error, so the job is recorded and reported as failed.
 */
import { db, tenantIds, type Tx, withTenant } from './db.js';
import { captureError } from './errorReporter.js';

export class TenantFailures extends Error {
  constructor(readonly failures: ReadonlyArray<{ tenantId: string; error: unknown }>, total: number) {
    super(`Failed for ${failures.length} of ${total} organizations`);
    this.name = 'TenantFailures';
  }
}

/** Runs `fn` for each organization and returns the sum. Throws TenantFailures, after the last one, if any failed. */
export async function perTenant(fn: (tx: Tx) => Promise<number>): Promise<number> {
  const ids = await tenantIds();
  const failures: Array<{ tenantId: string; error: unknown }> = [];
  let total = 0;
  for (const tenantId of ids) {
    try {
      total += await withTenant(tenantId, fn, { prisma: db() });
    } catch (error) {
      failures.push({ tenantId, error });
    }
  }
  if (failures.length) throw new TenantFailures(failures, ids.length);
  return total;
}

/**
 * Reports a job's error; a round over the organizations reports each one's own, with its organization.
 * Alike errors are reported once a minute (errorReporter.ts), so the log names every organization.
 */
export function captureJobError(job: string, err: unknown): void {
  if (!(err instanceof TenantFailures)) return void captureError(err, { source: 'job', tags: { job } });
  console.error(`[job] ${job}: ${err.message}: ${err.failures.map((f) => f.tenantId).join(', ')}`);
  for (const f of err.failures) captureError(f.error, { source: 'job', tenantId: f.tenantId, tags: { job } });
}
