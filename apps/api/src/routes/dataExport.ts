/**
 * The organization's full data export, for its administrators (tenant.configure).
 * Needs a recent sign-in, is never open to FH support visits, and is audited.
 * Two people (the owner's decision 3): one asks, another approves, and whoever asked can download for a day.
 * After offboarding it's the one thing the administrators can still reach.
 */
import { type Response, Router } from 'express';
import { type AuthContext, authOf, requirePermission, requireRecentAuth, requireWholeOrganization } from '../auth/middleware.js';
import { withTenant } from '../lib/db.js';
import { HttpError, forbidden } from '../lib/errors.js';
import { exportApproval, requestApproval } from '../services/approvals/approvals.js';
import { ExportClosed, exportSummary, oneExportAtATime, recordExport, writeCityExport } from '../services/platform/cityExport.js';
import { h } from './context.js';

export const dataExportRouter = Router();

dataExportRouter.get(
  '/data-export',
  requirePermission('tenant.configure'),
  requireWholeOrganization('tenant.configure'),
  h(async (req, res) => {
    const a = authOf(req);
    if (a.support) throw forbidden('The data export is only for the organization’s own administrators.');
    const [summary, t] = await Promise.all([exportSummary(a.tenantId), withTenant(a.tenantId, (tx) => tx.tenant.findFirstOrThrow({ select: { disabledAt: true, exportUntil: true, deleteAfter: true } }))]);
    const last = await withTenant(a.tenantId, (tx) => tx.auditLog.findFirst({ where: { action: 'data.export' }, orderBy: { at: 'desc' } }));
    const approval = await withTenant(a.tenantId, (tx) => exportApproval(tx, a.userId));
    res.json({ ...summary, approval, closed: !!t.disabledAt, exportUntil: t.exportUntil, deleteAfter: t.deleteAfter?.toISOString().slice(0, 10) ?? null, lastExport: last ? { at: last.at, by: last.actorId } : null });
  }),
);

/** Every SIN, bank account and medical note (SEC-07): an HR administrator of the organization who proved a second factor. */
function assertHrInPerson(a: AuthContext) {
  if (a.support) throw forbidden('The data export is only for the organization’s own administrators.');
  if (!a.roles.includes('HR_ADMIN')) throw new HttpError(403, 'HR_ONLY', 'Only an HR administrator can download the organization’s data.');
  if (!a.mfa) throw new HttpError(403, 'PASSKEY_REQUIRED', 'Sign in with your passkey to download the organization’s data.');
}

/** Asks for the download: someone else has to approve it first. */
dataExportRouter.post(
  '/data-export/request',
  requirePermission('tenant.configure'),
  requireWholeOrganization('tenant.configure'),
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    assertHrInPerson(a);
    const approval = await withTenant(a.tenantId, async (tx) => {
      if ((await exportApproval(tx, a.userId)).status === 'NONE') await requestApproval(tx, a, 'data_export', {}, { subject: a.userId, again: true });
      return exportApproval(tx, a.userId);
    });
    res.status(202).json({ approval });
  }),
);

/** How long the download may go without taking anything, and how long a whole export may take. */
export const EXPORT_PACE = { stallMs: 2 * 60_000, maxMs: 60 * 60_000 };

/**
 * The reader sets the pace (SEC-18): `drained` waits until what was written has gone out, and
 * `finished` until the end has. Both stop, and the download is closed, when the reader goes away,
 * stops reading for `stallMs`, or the export passes `maxMs`: a reader that trickles can't hold one of
 * the process's export slots (shared by every organization) for ever.
 */
export function pacedDownload(res: Pick<Response, 'destroyed' | 'writableNeedDrain' | 'writableFinished' | 'on' | 'off' | 'destroy'>, pace = EXPORT_PACE) {
  const deadline = setTimeout(() => res.destroy(), pace.maxMs);
  deadline.unref?.();
  const wait = (ready: () => boolean, event: 'drain' | 'finish') =>
    new Promise<void>((resolve, reject) => {
      if (res.destroyed) return reject(new ExportClosed());
      if (ready()) return resolve();
      const done = () => {
        clearTimeout(stall);
        res.off(event, done);
        res.off('close', done);
        if (res.destroyed && !ready()) reject(new ExportClosed());
        else resolve();
      };
      const stall = setTimeout(() => {
        res.destroy();
        done();
      }, pace.stallMs);
      stall.unref?.();
      res.on(event, done);
      res.on('close', done);
    });
  return {
    drained: () => wait(() => !res.writableNeedDrain, 'drain'),
    finished: () => wait(() => res.writableFinished, 'finish'),
    stop: () => clearTimeout(deadline),
  };
}

dataExportRouter.get(
  '/data-export/download',
  requirePermission('tenant.configure'),
  requireWholeOrganization('tenant.configure'),
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    assertHrInPerson(a);
    if ((await withTenant(a.tenantId, (tx) => exportApproval(tx, a.userId))).status !== 'READY') throw new HttpError(403, 'EXPORT_NEEDS_APPROVAL', 'Someone else has to approve this download first.');
    const [me, t] = await withTenant(a.tenantId, (tx) => Promise.all([tx.user.findUniqueOrThrow({ where: { id: a.userId }, select: { firstName: true, lastName: true } }), tx.tenant.findFirstOrThrow({ select: { subdomain: true } })]));
    // One export per organization at a time, and the reader sets the pace (SEC-18).
    await oneExportAtATime(a.tenantId, async () => {
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${t.subdomain}-data-${new Date().toISOString().slice(0, 10)}.zip"`);
      res.setHeader('Cache-Control', 'no-store');
      // Recorded before the first byte leaves, with how much is going.
      const summary = await exportSummary(a.tenantId);
      await recordExport(a.tenantId, a.userId, { tables: summary.tables.length, rows: summary.tables.reduce((n, x) => n + x.rows, 0), files: summary.files }, `${me.firstName} ${me.lastName}`);
      const pace = pacedDownload(res);
      try {
        await writeCityExport(
          a.tenantId,
          { userId: a.userId, name: `${me.firstName} ${me.lastName}` },
          (chunk, final) => {
            res.write(Buffer.from(chunk));
            if (final) res.end();
          },
          pace.drained,
        );
        // The last part (manifest, README, the zip's index) has gone out too before the lock is let go.
        await pace.finished();
      } finally {
        pace.stop();
      }
    });
  }),
);
