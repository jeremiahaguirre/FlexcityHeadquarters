/**
 * Two people for changes to the whole organization (the owner's decision 3, SECURITY.md 2.1).
 *
 * One person asks: the change is stored, not made. Another approves it, with a recent passkey, and
 * it is made then, in the same transaction, if it still may be (kinds.ts). The second person is any
 * other HR administrator for the whole organization, or the second approver the organization named.
 * Nobody approves what they asked for, or what is about them. Where the organization has nobody else
 * at all, FH support can, from the Dev console, only while the organization allows support access.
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
/** Shown for a decision by FH's own staff, as in support visits: never the FH person's name. */
const FH_SUPPORT = 'FlexcityHeadquarters';

export const isOpen = (r: Pick<ApprovalRequest, 'status' | 'expiresAt'>) => r.status === 'PENDING' && r.expiresAt > new Date();
const openOnes = (): Prisma.ApprovalRequestWhereInput => ({ status: 'PENDING', expiresAt: { gt: new Date() } });

/** Working here now, read in the transaction, not from the access caches. */
const working = { status: 'ACTIVE', anonymizedAt: null, processingRestrictedAt: null } as const;

/**
 * Who may approve, without `except` (whoever asked, and whoever it is about): only people who can confirm it's them,
 * with their own passkey or the city's single sign-on. `evenWithout`: also those who still have to set one up.
 */
export async function approversOf(tx: Tx, tenantId: string, except: Array<string | null | undefined>, evenWithout = false): Promise<string[]> {
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { secondApproverId: true, disabledAt: true } });
  // A closed organization opens only to its HR administrators, for its data export: the named person can't sign in.
  const secondApproverId = tenant.disabledAt ? null : tenant.secondApproverId;
  const people = await tx.user.findMany({
    where: { ...working, id: { notIn: except.filter((x): x is string => !!x) }, OR: [hrAdminFilter, ...(secondApproverId ? [{ id: secondApproverId }] : [])] },
    select: { id: true, ssoSubject: true },
    orderBy: { id: 'asc' },
  });
  const withPasskey = new Set((await tx.passkey.findMany({ where: { userId: { in: people.map((p) => p.id) } }, select: { userId: true } })).map((k) => k.userId));
  return people.filter((p) => evenWithout || withPasskey.has(p.id) || p.ssoSubject).map((p) => p.id);
}

/** What exactly would change, for whoever decides: setting, from, to. */
const detailOf = (r: Pick<ApprovalRequest, 'kind' | 'payload'>) => KINDS[r.kind as ApprovalKind]?.detail?.(r.payload) ?? null;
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
  if (approve) await applyChange(tx, a.tenantId, r);
  const done = await tx.approvalRequest.update({ where: { id }, data: { status: approve ? 'APPROVED' : 'DECLINED', decidedById: a.userId, decidedAt: new Date(), note } });
  await audit(tx, { tenantId: a.tenantId, actorId: a.userId, action: approve ? 'approval.approved' : 'approval.declined', entity: 'ApprovalRequest', entityId: id, after: { kind: r.kind, requestedById: r.requestedById, ...(r.payload as object) } });
  if (r.requestedById) await notify(tx, a.tenantId, [{ userId: r.requestedById, type: approve ? 'approval_approved' : 'approval_declined', link: (approve && KINDS[r.kind as ApprovalKind]?.link) || LINK }]);
  return done;
}

/** Whether the organization has nobody at all who could be this request's second person, passkey or not. */
const nobodyCould = async (tx: Tx, tenantId: string, r: ApprovalRequest) => (await approversOf(tx, tenantId, [r.requestedById, aboutWhom(r)], true)).length === 0;

/**
 * FH support as the second person, in the Dev console (the owner's decision 3): only for an
 * organization with nobody else who could be, and only while it allows support access (its consent,
 * held for this transaction). The organization's audit log says so, and its HR administrators get an
 * email whatever their email settings are.
 */
export async function decideAsSupport(tx: Tx, tenantId: string, adminId: string, id: string, approve: boolean, note: string | null): Promise<ApprovalRequest> {
  const grant = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "SupportGrant" WHERE "revokedAt" IS NULL AND "expiresAt" > now() ORDER BY "expiresAt" DESC LIMIT 1 FOR SHARE`;
  if (!grant.length) throw conflict('NO_CONSENT', 'The organization hasn’t allowed support access, or its permission has ended. Ask their HR to allow it in Settings.');
  const r = await locked(tx, id);
  if (!(await nobodyCould(tx, tenantId, r))) throw conflict('CITY_CAN_DECIDE', 'Someone in the organization can approve this, once they have a passkey. Only they can.');
  if (approve) await applyChange(tx, tenantId, r);
  const done = await tx.approvalRequest.update({ where: { id }, data: { status: approve ? 'APPROVED' : 'DECLINED', decidedByAdminId: adminId, decidedAt: new Date(), note } });
  await audit(tx, { tenantId, actorId: null, action: approve ? 'fh.approval.approved' : 'fh.approval.declined', entity: 'ApprovalRequest', entityId: id, after: { kind: r.kind, requestedById: r.requestedById, grantId: grant[0]!.id, ...(r.payload as object) } });
  if (r.requestedById) await notify(tx, tenantId, [{ userId: r.requestedById, type: approve ? 'approval_approved' : 'approval_declined', link: (approve && KINDS[r.kind as ApprovalKind]?.link) || LINK }]);
  if (approve) {
    const admins = await tx.user.findMany({ where: { status: 'ACTIVE', anonymizedAt: null, ...hrAdminFilter }, select: { email: true, locale: true } });
    await tx.emailOutbox.createMany({ data: admins.map((h) => ({ tenantId, toEmail: h.email, template: 'approval_by_support', locale: h.locale, params: {} })) });
  }
  return done;
}

/** What FH support can answer now for this organization (shown only while it allows support access). */
export async function approvalsForSupport(tx: Tx, tenantId: string) {
  const out = [];
  for (const r of await tx.approvalRequest.findMany({ where: openOnes(), orderBy: { createdAt: 'desc' } })) {
    if (!(await nobodyCould(tx, tenantId, r))) continue;
    const about = aboutWhom(r);
    const people = await tx.user.findMany({ where: { id: { in: [r.requestedById, about].filter((x): x is string => !!x) } }, select: { id: true, firstName: true, lastName: true } });
    const nameOf = (who: string | null) => people.filter((p) => p.id === who).map((p) => `${p.firstName} ${p.lastName}`)[0] ?? null;
    out.push({ id: r.id, kind: r.kind, about: nameOf(about), detail: detailOf(r), requestedBy: nameOf(r.requestedById), createdAt: r.createdAt, expiresAt: r.expiresAt });
  }
  return out;
}

/** Makes the change, as the person who asked: they must still be here and still hold the power it needs. */
async function applyChange(tx: Tx, tenantId: string, r: ApprovalRequest) {
  const kind = KINDS[r.kind as ApprovalKind];
  if (!kind) throw notFound('Request');
  const who = r.requestedById ? await tx.user.findUnique({ where: { id: r.requestedById, ...working }, select: { id: true, roles: true } }) : null;
  const access = who && (await accessOf(tenantId, who.id, who.roles));
  if (!access || !access.permissions.has(kind.needs) || !access.wholeOrg.has(kind.needs) || access.scope) throw conflict('REQUESTER_CHANGED', 'The person who asked for this can no longer make this change. Decline it; someone else can ask again.');
  await kind.apply(tx, tenantId, r.payload, r);
}

/** An approved data export can be downloaded for this long, by whoever asked. */
export const EXPORT_OPEN_MS = 24 * 3_600_000;

/** Where someone's own request to download everything stands: approved and still open, waiting, or neither. */
export async function exportApproval(tx: Tx, userId: string): Promise<{ status: 'READY' | 'PENDING' | 'NONE'; until: Date | null }> {
  const mine = { kind: 'data_export', requestedById: userId };
  const ok = await tx.approvalRequest.findFirst({ where: { ...mine, status: 'APPROVED', decidedAt: { gt: new Date(Date.now() - EXPORT_OPEN_MS) } }, orderBy: { decidedAt: 'desc' } });
  if (ok) return { status: 'READY', until: new Date(ok.decidedAt!.getTime() + EXPORT_OPEN_MS) };
  const waiting = await tx.approvalRequest.findFirst({ where: { ...mine, ...openOnes() } });
  return waiting ? { status: 'PENDING', until: waiting.expiresAt } : { status: 'NONE', until: null };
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
      detail: detailOf(r),
      status: open ? 'PENDING' : r.status === 'PENDING' ? 'EXPIRED' : r.status,
      requestedBy: nameOf(r.requestedById),
      // An FH support visit can read these, as whoever allowed it, but never answers or cancels one.
      mine: r.requestedById === a.userId && !a.support,
      canDecide: others.includes(a.userId) && !a.support,
      // Nobody else here can approve it: name a second approver, or a second HR administrator.
      nobody: open && others.length === 0,
      // And nobody could, even with a passkey: FH support can, with the organization's permission.
      support: open && others.length === 0 && (await nobodyCould(tx, a.tenantId, r)),
      decidedBy: r.decidedByAdminId ? FH_SUPPORT : nameOf(r.decidedById),
      note: r.note,
      createdAt: r.createdAt,
      decidedAt: r.decidedAt,
      expiresAt: r.expiresAt,
    });
  }
  return { requests, secondApprover: secondApproverId ? { id: secondApproverId, name: nameOf(secondApproverId), active: !!names.get(secondApproverId)?.active } : null };
}
