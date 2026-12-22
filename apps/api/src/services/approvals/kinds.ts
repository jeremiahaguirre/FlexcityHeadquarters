/** The changes that need two people, and how each is made once the second one approves. */
import type { ApprovalRequest } from '../../generated/prisma/client.js';
import type { Permission } from '../../auth/permissions.js';
import { isWholeOrgHrAdmin } from '../../auth/roles.js';
import { type Tx, audit } from '../../lib/db.js';
import { conflict, invalid } from '../../lib/errors.js';
import { notify } from '../notifications/notifier.js';
import { lockTenant } from '../../lib/tenantSettings.js';
import { type RetentionKey, readRetention } from '../privacy/retention.js';

export interface Change { key: RetentionKey; from: number; to: number }

interface Kind {
  /** What the person who asked must still hold, for the whole organization, when it is approved. */
  needs: Permission;
  /** Whom it is about, if anyone: they can't approve it. */
  about?: (payload: unknown) => string | null;
  /** What exactly would change, shown to whoever decides. */
  detail?: (payload: unknown) => Change[];
  /** Where whoever asked goes once it's approved, when there's something left to do. */
  link?: string;
  apply: (tx: Tx, tenantId: string, payload: unknown, r: ApprovalRequest) => Promise<void>;
}

const changesOf = (payload: unknown) => (payload as { changes: Change[] }).changes;
const userIdOf = (payload: unknown) => (payload as { userId?: string | null }).userId ?? null;

/** Someone who can be the second person without being an HR administrator already. */
export async function assertCanBeSecondApprover(tx: Tx, userId: string) {
  const u = await tx.user.findUnique({ where: { id: userId }, select: { status: true, anonymizedAt: true, processingRestrictedAt: true, roles: true, ssoSubject: true } });
  if (!u || u.status !== 'ACTIVE' || u.anonymizedAt || u.processingRestrictedAt) throw invalid('APPROVER_NOT_ACTIVE', 'Choose someone who works here now.');
  if (isWholeOrgHrAdmin(u)) throw invalid('APPROVER_IS_HR', 'HR administrators can already approve. Choose someone else.');
  if (!u.ssoSubject && !(await tx.passkey.count({ where: { userId } }))) throw invalid('APPROVER_NO_PASSKEY', 'They need to set up their own passkey first.');
}

export const KINDS = {
  /** Pay runs no longer need a second person (D-7). */
  payroll_two_person_off: {
    needs: 'payroll.approve',
    apply: async (tx, tenantId, _payload, r) => {
      // This one setting only, whatever else is being saved at the same moment.
      await tx.$executeRaw`UPDATE "Tenant" SET "payrollSettings" = jsonb_set("payrollSettings", '{twoPersonApproval}', 'false') WHERE id = ${tenantId}::uuid`;
      await audit(tx, { tenantId, actorId: r.requestedById, action: 'payroll.settings', entity: 'Tenant', entityId: tenantId, after: { twoPersonApproval: false, approvalId: r.id } });
    },
  },
  /** Names, changes or removes the second approver. */
  second_approver: {
    needs: 'tenant.configure',
    about: userIdOf,
    apply: async (tx, tenantId, payload, r) => {
      const userId = userIdOf(payload);
      if (userId) await assertCanBeSecondApprover(tx, userId);
      const { secondApproverId } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { secondApproverId: true } });
      if (secondApproverId === userId) throw conflict('NOTHING_TO_CHANGE', 'That’s already how it is.');
      await tx.tenant.update({ where: { id: tenantId }, data: { secondApproverId: userId } });
      await audit(tx, { tenantId, actorId: r.requestedById, action: 'approval.second_approver', entity: 'Tenant', entityId: tenantId, before: { userId: secondApproverId }, after: { userId, approvalId: r.id } });
      if (userId) await notify(tx, tenantId, [{ userId, type: 'second_approver_named', link: '/second-approvals' }]);
    },
  },
  /** Downloading everything the organization keeps: approving opens the download for a day, to whoever asked (exportApproval). */
  data_export: { needs: 'tenant.configure', link: '/export', apply: async () => undefined },
  /** Routine records are deleted sooner than now. */
  retention_shorter: {
    needs: 'tenant.configure',
    detail: changesOf,
    apply: async (tx, tenantId, payload, r) => {
      await lockTenant(tx, tenantId);
      const now = readRetention((await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { retentionSettings: true } })).retentionSettings);
      const changes = changesOf(payload);
      // Only exactly what was shown: a period changed since then is asked for again.
      if (changes.some((c) => now[c.key] !== c.from)) throw conflict('CHANGED_SINCE', 'This setting changed after the request was made. Decline it, and ask again if it’s still needed.');
      const to = Object.fromEntries(changes.map((c) => [c.key, c.to]));
      await tx.$executeRaw`UPDATE "Tenant" SET "retentionSettings" = COALESCE("retentionSettings", '{}'::jsonb) || ${JSON.stringify(to)}::jsonb WHERE id = ${tenantId}::uuid`;
      await audit(tx, { tenantId, actorId: r.requestedById, action: 'settings.retention', entity: 'Tenant', entityId: tenantId, before: now, after: { ...now, ...to, approvalId: r.id } });
    },
  },
} satisfies Record<string, Kind> as Record<'payroll_two_person_off' | 'second_approver' | 'data_export' | 'retention_shorter', Kind>;
export type ApprovalKind = keyof typeof KINDS;
