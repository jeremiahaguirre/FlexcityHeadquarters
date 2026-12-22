/**
 * Two people for changes to the whole organization (the owner's decision 3, SECURITY.md 2.1).
 *
 * One person asks: the change is stored, not made. Another approves it, with a recent passkey, and
 * it is made then, in the same transaction, if it still may be (kinds.ts). The second person is any
 * other HR administrator for the whole organization, or the second approver the organization named.
 * Nobody approves what they asked for, or what is about them.
 */
import type { ApprovalRequest, Prisma } from '../../generated/prisma/client.js';
import { type AuthContext, accessOf } from '../../auth/middleware.js';
import { hrAdminFilter, isWholeOrgHrAdmin } from '../../auth/roles.js';
import { type Tx, advisoryLock, audit } from '../../lib/db.js';
import { HttpError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { notify } from '../notifications/notifier.js';
import { KINDS, type ApprovalKind } from './kinds.js';

export const APPROVAL_MS = 7 * 86_400_000;
const LINK = '/second-approvals';

export const isOpen = (r: Pick<ApprovalRequest, 'status' | 'expiresAt'>) => r.status === 'PENDING' && r.expiresAt > new Date();
const openOnes = (): Prisma.ApprovalRequestWhereInput => ({ status: 'PENDING', expiresAt: { gt: new Date() } });

/** Working here now, read in the transaction, not from the access caches. */
const working = { status: 'ACTIVE', anonymizedAt: null, processingRestrictedAt: null } as const;

/** Who may approve, without `except` (whoever asked, and whoever it is about): only people who can confirm it's them, with their own passkey or the city's single sign-on. */
export async function approversOf(tx: Tx, tenantId: string, except: Array<string | null | undefined>): Promise<string[]> {
  const { secondApproverId } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { secondApproverId: true } });
  const people = await tx.user.findMany({
    where: { ...working, id: { notIn: except.filter((x): x is string => !!x) }, OR: [hrAdminFilter, ...(secondApproverId ? [{ id: secondApproverId }] : [])] },
    select: { id: true, ssoSubject: true },
    orderBy: { id: 'asc' },
  });
  const withPasskey = new Set((await tx.passkey.findMany({ where: { userId: { in: people.map((p) => p.id) } }, select: { userId: true } })).map((k) => k.userId));
  return people.filter((p) => withPasskey.has(p.id) || p.ssoSubject).map((p) => p.id);
}

const aboutWhom = (r: Pick<ApprovalRequest, 'kind' | 'payload'>) => KINDS[r.kind as ApprovalKind]?.about?.(r.payload) ?? null;

/** Whether a change of this kind is waiting for its second person. */
export const isWaiting = async (tx: Tx, kind: ApprovalKind) => (await tx.approvalRequest.count({ where: { kind, ...openOnes() } })) > 0;

/** Asks for a change. One open request per kind and subject; asking again while it waits returns it (`again`), or is refused. */
export async function requestApproval(tx: Tx, a: Pick<AuthContext, 'tenantId' | 'userId'>, kind: ApprovalKind, payload: Prisma.InputJsonObject, opts: { subject?: string; again?: boolean } = {}): Promise<ApprovalRequest> {
  const subject = opts.subject ?? '';
  await advisoryLock(tx, `approval:${a.tenantId}:${kind}:${subject}`);
  const waiting = await tx.approvalRequest.findFirst({ where: { kind, subject, ...openOnes() } });
  if (waiting) {
    if (opts.again) return waiting;
    throw conflict('APPROVAL_PENDING', 'This change is already waiting for a second person.');
  }
  const r = await tx.approvalRequest.create({ data: { tenantId: a.tenantId, kind, subject, payload, requestedById: a.userId, expiresAt: new Date(Date.now() + APPROVAL_MS) } });
  await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'approval.requested', entity: 'ApprovalRequest', entityId: r.id, after: { kind, ...payload } });
  const to = await approversOf(tx, a.tenantId, [a.userId, aboutWhom(r)]);
  await notify(tx, a.tenantId, to.map((userId) => ({ userId, type: 'approval_requested', link: LINK, email: 'approval_requested' })));
  return r;
}

/** The request under its lock: deciding and cancelling the same one can't both happen. */
async function locked(tx: Tx, id: string): Promise<ApprovalRequest> {
  await tx.$queryRaw`SELECT 1 FROM "ApprovalRequest" WHERE id = ${id}::uuid FOR UPDATE`;
  const r = await tx.approvalRequest.findUnique({ where: { id } });
  if (!r) throw notFound('Request');
  if (!isOpen(r)) throw conflict('APPROVAL_CLOSED', 'This request was already decided, cancelled or has expired.');
  return r;
}

/** The second person's answer. Approving makes the change now, or refuses if it may no longer be made. */
export async function decideApproval(tx: Tx, a: AuthContext, id: string, approve: boolean, note: string | null): Promise<ApprovalRequest> {
  const r = await locked(tx, id);
  if (r.requestedById === a.userId) throw new HttpError(403, 'OWN_APPROVAL', 'Someone else has to approve what you asked for.');
  if (!(await approversOf(tx, a.tenantId, [r.requestedById, aboutWhom(r)])).includes(a.userId)) throw new HttpError(403, 'NOT_AN_APPROVER', 'Only another HR administrator, or the second approver your organization named, can decide this.');
  if (approve) await apply(tx, a.tenantId, r);
  const done = await tx.approvalRequest.update({ where: { id }, data: { status: approve ? 'APPROVED' : 'DECLINED', decidedById: a.userId, decidedAt: new Date(), note } });
  await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: approve ? 'approval.approved' : 'approval.declined', entity: 'ApprovalRequest', entityId: id, after: { kind: r.kind, requestedById: r.requestedById, ...(r.payload as object) } });
  if (r.requestedById) await notify(tx, a.tenantId, [{ userId: r.requestedById, type: approve ? 'approval_approved' : 'approval_declined', link: LINK }]);
  return done;
}

/** Makes the change, as the person who asked: they must still be here and still hold the power it needs. */
async function apply(tx: Tx, tenantId: string, r: ApprovalRequest) {
  const kind = KINDS[r.kind as ApprovalKind];
  if (!kind) throw notFound('Request');
  const who = r.requestedById ? await tx.user.findUnique({ where: { id: r.requestedById, ...working }, select: { id: true, roles: true } }) : null;
  const access = who && (await accessOf(tenantId, who.id, who.roles));
  if (!access || !access.permissions.has(kind.needs) || !access.wholeOrg.has(kind.needs) || access.scope) throw conflict('REQUESTER_CHANGED', 'The person who asked for this can no longer make this change. Decline it; someone else can ask again.');
  await kind.apply(tx, tenantId, r.payload, r);
}

/** The person who asked changes their mind. */
export async function cancelApproval(tx: Tx, a: AuthContext, id: string): Promise<void> {
  const r = await locked(tx, id);
  if (r.requestedById !== a.userId) throw forbidden('Only the person who asked can cancel this request.');
  await tx.approvalRequest.update({ where: { id }, data: { status: 'CANCELLED', decidedById: a.userId, decidedAt: new Date() } });
  await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: 'approval.cancelled', entity: 'ApprovalRequest', entityId: id, after: { kind: r.kind } });
}

/** What someone sees: their own requests; for people who can approve, everyone's. Newest first. */
export async function approvalsFor(tx: Tx, a: AuthContext) {
  const mayApprove = (await approversOf(tx, a.tenantId, [])).includes(a.userId) || isWholeOrgHrAdmin(a);
  const rows = await tx.approvalRequest.findMany({ where: mayApprove ? {} : { requestedById: a.userId }, orderBy: { createdAt: 'desc' }, take: 50 });
  const { secondApproverId } = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { secondApproverId: true } });
  const ids = [...new Set([secondApproverId, ...rows.flatMap((r) => [r.requestedById, r.decidedById, aboutWhom(r)])].filter((x): x is string => !!x))];
  const names = new Map((await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, status: true } })).map((u) => [u.id, { name: `${u.firstName} ${u.lastName}`, active: u.status === 'ACTIVE' }]));
  const nameOf = (id: string | null) => (id ? (names.get(id)?.name ?? null) : null);
  const requests = [];
  for (const r of rows) {
    const about = aboutWhom(r);
    const open = isOpen(r);
    const others = open ? await approversOf(tx, a.tenantId, [r.requestedById, about]) : [];
    requests.push({
      id: r.id,
      kind: r.kind,
      about: nameOf(about),
      status: open ? 'PENDING' : r.status === 'PENDING' ? 'EXPIRED' : r.status,
      requestedBy: nameOf(r.requestedById),
      // An FH support visit can read these, as whoever allowed it, but never answers or cancels one.
      mine: r.requestedById === a.userId && !a.support,
      canDecide: others.includes(a.userId) && !a.support,
      // Nobody else here can approve it: name a second approver, or a second HR administrator.
      nobody: open && others.length === 0,
      decidedBy: nameOf(r.decidedById),
      note: r.note,
      createdAt: r.createdAt,
      decidedAt: r.decidedAt,
      expiresAt: r.expiresAt,
    });
  }
  return { requests, secondApprover: secondApproverId ? { id: secondApproverId, name: nameOf(secondApproverId), active: !!names.get(secondApproverId)?.active } : null };
}
