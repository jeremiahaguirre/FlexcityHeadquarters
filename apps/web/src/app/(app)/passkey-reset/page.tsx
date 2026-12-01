'use client';

import { KeyRound } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Card, CardBody } from '@/components/ui/Card';
import { PageHeader } from '@/components/ui/PageHeader';
import { api, setAccessToken } from '@/lib/api';
import { errorText } from '@/lib/apiError';
import { addPasskey, cancelled } from '@/lib/passkeys';

/**
 * A passkey reset link (D-35), opened from the person's own signed-in session: it removes their old
 * passkeys, then they set up a new one here.
 */
export default function PasskeyResetPage() {
  const { t } = useTranslation();
  const [state, setState] = useState<'working' | 'ready' | 'done' | 'failed'>('working');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const once = useRef(false);
  useEffect(() => {
    if (once.current) return;
    once.current = true;
    const token = new URLSearchParams(window.location.search).get('token') ?? '';
    // The link isn't kept in the address bar or history once read.
    window.history.replaceState(null, '', '/passkey-reset');
    api<{ accessToken: string }>('/api/auth/passkey-reset', { method: 'POST', body: { token } }).then(
      (r) => {
        setAccessToken(r.accessToken);
        setState('ready');
      },
      (e) => {
        setError(errorText(t, e));
        setState('failed');
      },
    );
  }, [t]);
  const setUp = async () => {
    setBusy(true);
    setError(null);
    try {
      await addPasskey();
      setState('done');
    } catch (e) {
      if (!cancelled(e)) setError(errorText(t, e, t('passkeys.failed')));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid max-w-xl gap-6">
      <PageHeader title={t('passkeyReset.title')} />
      <Card>
        <CardBody className="grid gap-4">
          {state === 'working' ? <p className="text-small text-muted">{t('passkeyReset.working')}</p> : null}
          {state === 'ready' ? (
            <>
              <p className="text-body">{t('passkeyReset.done')}</p>
              <Button icon={<KeyRound className="h-5 w-5" aria-hidden="true" />} loading={busy} onClick={() => void setUp()}>{t('passkeyReset.setUp')}</Button>
            </>
          ) : null}
          {state === 'done' ? <p className="text-body">{t('passkeys.added')}</p> : null}
          {error ? <p role="alert" className="text-small text-danger">{error}</p> : null}
        </CardBody>
      </Card>
    </div>
  );
}
