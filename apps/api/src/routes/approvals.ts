/** Changes to the whole organization that need a second person (services/approvals). */
import { type RequestHandler, Router } from 'express';
import { z } from 'zod';
import { authOf, holdsForWholeOrganization, requirePermission, requireRecentAuth, requireWholeOrganization } from '../auth/middleware.js';
import { withTenant } from '../lib/db.js';
import { HttpError, forbidden, invalid } from '../lib/errors.js';
import { approvalsFor, cancelApproval, decideApproval, requestApproval } from '../services/approvals/approvals.js';
import { assertCanBeSecondApprover } from '../services/approvals/kinds.js';
import { h } from './context.js';

export const approvalsRouter = Router();
const uuid = z.string().uuid();

/** Asking and deciding are done with a passkey, in person: never by an FH support visit. */
const inPerson: RequestHandler = (req, _res, next) => {
  const a = authOf(req);
  if (a.support) return next(forbidden('Only the organization’s own people can do this.'));
  next(a.mfa ? undefined : new HttpError(403, 'PASSKEY_REQUIRED', 'Sign in with your passkey to continue.'));
};

approvalsRouter.get(
  '/second-approvals',
  h(async (req, res) => {
    const a = authOf(req);
    const view = await withTenant(a.tenantId, (tx) => approvalsFor(tx, a));
    res.json({ ...view, canName: holdsForWholeOrganization(a, 'tenant.configure') && !a.support });
  }),
);

approvalsRouter.post(
  '/second-approvals/:id/decision',
  inPerson,
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    const b = z.object({ approve: z.boolean(), note: z.string().trim().max(300).nullable().optional() }).parse(req.body);
    const r = await withTenant(a.tenantId, (tx) => decideApproval(tx, a, uuid.parse(req.params.id), b.approve, b.note || null));
    res.json({ id: r.id, status: r.status });
  }),
);

approvalsRouter.delete(
  '/second-approvals/:id',
  h(async (req, res) => {
    const a = authOf(req);
    if (a.support) throw forbidden('Only the organization’s own people can do this.');
    await withTenant(a.tenantId, (tx) => cancelApproval(tx, a, uuid.parse(req.params.id)));
    res.status(204).end();
  }),
);

/** Asks to name, change or remove the second approver: itself a change that needs a second person. */
approvalsRouter.put(
  '/second-approvals/approver',
  requirePermission('tenant.configure'),
  requireWholeOrganization('tenant.configure'),
  inPerson,
  requireRecentAuth,
  h(async (req, res) => {
    const a = authOf(req);
    const { userId } = z.object({ userId: uuid.nullable() }).parse(req.body);
    if (userId === a.userId) throw invalid('APPROVER_IS_YOU', 'Choose someone other than yourself.');
    const r = await withTenant(a.tenantId, async (tx) => {
      const now = (await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { secondApproverId: true } })).secondApproverId;
      if (now === userId) throw invalid('NOTHING_TO_CHANGE', 'That’s already how it is.');
      if (userId) await assertCanBeSecondApprover(tx, userId);
      return requestApproval(tx, a, 'second_approver', { userId });
    });
    res.status(202).json({ approval: { id: r.id, status: r.status } });
  }),
);
