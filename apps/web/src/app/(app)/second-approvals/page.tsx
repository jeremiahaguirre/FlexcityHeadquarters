'use client';

import { useTranslation } from 'react-i18next';
import { SecondApprovalsCard } from '@/components/approvals/SecondApprovalsCard';
import { PageHeader } from '@/components/ui/PageHeader';

/** Changes to the whole organization that wait for a second person. Notifications link here; HR also finds it in Settings. */
export default function SecondApprovalsPage() {
  const { t } = useTranslation();
  return (
    <>
      <PageHeader title={t('secondApprovals.title')} description={t('secondApprovals.help')} />
      <div className="grid max-w-3xl gap-6">
        <SecondApprovalsCard heading={false} />
      </div>
    </>
  );
}
