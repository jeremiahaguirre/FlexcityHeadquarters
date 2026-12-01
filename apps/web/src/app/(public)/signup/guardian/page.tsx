'use client';

import { CheckCircle2, UserPlus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Card, CardBody } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ListSkeleton } from '@/components/ui/Skeleton';
import { api } from '@/lib/api';
import { errorText } from '@/lib/apiError';

interface Asked { requester: string; email: string; phone: string; participant: string; set: string; expiresAt: string }

/**
 * The family on file answers a request to add a guardian (SEC-27), from the link emailed to them.
 * The link works once; afterwards, or once it expires, it shows as no longer valid.
 */
export default function GuardianRequestPage() {
  const { t } = useTranslation();
  const [token, setToken] = useState<string | null>(null);
  const [asked, setAsked] = useState<Asked | null | 'gone'>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<'approved' | 'rejected' | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const tk = new URLSearchParams(window.location.search).get('token');
    setToken(tk);
    if (!tk) return setAsked('gone');
    api<Asked>(`/api/public/guardian-requests/${encodeURIComponent(tk)}`, {}, false).then(setAsked, () => setAsked('gone'));
  }, []);
  const answer = async (approve: boolean) => {
    if (!token) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/public/guardian-requests/${encodeURIComponent(token)}`, { method: 'POST', body: { approve } }, false);
      setDone(approve ? 'approved' : 'rejected');
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  if (asked === null) return <ListSkeleton rows={2} />;
  if (asked === 'gone') return <EmptyState icon={UserPlus} title={t('guardianRequest.gone')}>{t('guardianRequest.goneHelp')}</EmptyState>;
  if (done) {
    return (
      <Card className="mx-auto max-w-xl">
        <CardBody className="grid gap-3 text-center">
          <CheckCircle2 className="mx-auto h-12 w-12 text-ok" aria-hidden="true" />
          <h1 className="text-title">{t(done === 'approved' ? 'guardianRequest.approved' : 'guardianRequest.rejected', { name: asked.requester })}</h1>
        </CardBody>
      </Card>
    );
  }
  return (
    <Card className="mx-auto max-w-xl">
      <CardBody className="grid gap-4">
        <h1 className="text-title">{t('guardianRequest.title', { name: asked.requester })}</h1>
        <p className="text-body">{t('guardianRequest.body', { name: asked.requester, participant: asked.participant, set: asked.set })}</p>
        <p className="rounded-xl bg-warn-bg px-4 py-3 text-small text-warn">{t('guardianRequest.contact', { email: asked.email, phone: asked.phone })}</p>
        <p className="text-small text-muted">{t('guardianRequest.help', { name: asked.requester })}</p>
        {error ? <p role="alert" className="text-small text-danger">{error}</p> : null}
        <div className="flex flex-wrap gap-2">
          <Button loading={busy} onClick={() => void answer(true)}>{t('guardianRequest.approve')}</Button>
          <Button variant="secondary" disabled={busy} onClick={() => void answer(false)}>{t('guardianRequest.reject')}</Button>
        </div>
      </CardBody>
    </Card>
  );
}
