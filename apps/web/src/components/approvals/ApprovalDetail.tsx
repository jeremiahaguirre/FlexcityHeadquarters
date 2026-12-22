'use client';

import { useTranslation } from 'react-i18next';
import type { ApprovalChange } from '@/lib/secondApprovals';

/** What exactly would change, for whoever decides: each retention period, from and to. */
export function ApprovalDetail({ changes }: { changes?: ApprovalChange[] | null }) {
  const { t, i18n } = useTranslation();
  if (!changes?.length) return null;
  const n = (v: number) => v.toLocaleString(i18n.language);
  return (
    <ul className="grid gap-0.5 text-caption text-muted">
      {changes.map((c) => <li key={c.key}>{t('secondApprovals.fromTo', { what: t(`retention.${c.key}`), from: n(c.from), to: n(c.to) })}</li>)}
    </ul>
  );
}
