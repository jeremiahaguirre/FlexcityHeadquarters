import type { TFunction } from 'i18next';

/** One setting a request would change. */
export interface ApprovalChange { key: string; from: number; to: number }

/** What a change that needs two people is, in the reader's language. */
export const approvalText = (t: TFunction, r: { kind: string; about: string | null }) =>
  t(`secondApprovals.kind.${r.kind === 'second_approver' && !r.about ? 'second_approver_none' : r.kind}`, { name: r.about ?? '' });
