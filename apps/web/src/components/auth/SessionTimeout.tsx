'use client';

import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSignOutCheck } from '@/components/shell/SignOutCheck';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { installActivity, lastInput } from '@/lib/activity';
import { api } from '@/lib/api';
import { DEMO } from '@/lib/demo';
import { formatTime } from '@/lib/format';
import { deviceLocalIso } from '@/lib/offlinePunches';
import { type Ends, type SessionLeft, endsFrom, timeoutStep } from '@/lib/sessionTimeout';

/**
 * Automatic sign-out, as the person sees it: a warning two minutes before a sign-in nobody is using
 * ends, and one five minutes before the longest sign-in allowed is up. The API ends it, not this
 * screen: its refusal takes the app to the sign-in page (lib/session.tsx). Without a connection
 * nothing happens until it is back.
 */
export function SessionTimeout() {
  const { ask, dialog } = useSignOutCheck();
  return <TimeoutWarnings left={appLeft} onSignOut={ask}>{dialog}</TimeoutWarnings>;
}
const appLeft = () => api<SessionLeft | null>('/api/me/session');

/** The warnings themselves, for the app and for the Dev console. `left` asks the API for the time left, and must not change between renders. */
export function TimeoutWarnings({ left: timeLeft, onSignOut, children }: { left: () => Promise<SessionLeft | null>; onSignOut: () => void; children?: ReactNode }) {
  const { t, i18n } = useTranslation();
  const [warning, setWarning] = useState<'idle' | 'ending' | null>(null);
  const [seenEnding, setSeenEnding] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const ends = useRef<Ends | null>(null);
  const asking = useRef(false);

  const step = useCallback(async () => {
    const at = Date.now();
    setNow(at);
    const e = ends.current;
    const next = e ? timeoutStep(e, at, lastInput()) : 'ask';
    if (next !== 'ask') return setWarning(next === 'none' ? null : next);
    if (asking.current) return;
    asking.current = true;
    try {
      const s = await timeLeft();
      ends.current = s && endsFrom(s, at);
      const then = ends.current ? timeoutStep(ends.current, Date.now(), lastInput()) : 'none';
      setWarning(then === 'idle' || then === 'ending' ? then : null);
    } catch {
      // Signed out (the session provider handles it), or no answer: asked again at the next look.
      setWarning(null);
    } finally {
      asking.current = false;
    }
  }, [timeLeft]);

  useEffect(() => {
    if (DEMO) return;
    const off = installActivity();
    void step();
    const visible = () => document.visibilityState === 'visible' && void step();
    document.addEventListener('visibilitychange', visible);
    return () => {
      off();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [step]);
  // Every second while a countdown shows; otherwise a look now and then is enough.
  useEffect(() => {
    if (DEMO) return;
    const id = setInterval(() => void step(), warning === 'idle' ? 1000 : 15_000);
    return () => clearInterval(id);
  }, [step, warning]);

  // The click or key itself is the activity (lib/activity.ts); a dialog that closes by itself isn't.
  const stay = () => void step();
  const e = ends.current;
  const left = e ? Math.max(0, Math.ceil((e.idleAt - now) / 1000)) : 0;
  return (
    <>
      {children}
      <Dialog
        open={warning === 'idle'}
        onClose={stay}
        closeLabel={t('sessionTimeout.stay')}
        title={t('sessionTimeout.idleTitle')}
        description={t('sessionTimeout.idleBody', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` })}
        footer={
          <>
            <Button variant="secondary" onClick={onSignOut}>{t('sessionTimeout.signOut')}</Button>
            <Button onClick={stay}>{t('sessionTimeout.stay')}</Button>
          </>
        }
      />
      <Dialog
        open={warning === 'ending' && !seenEnding}
        onClose={() => warning === 'ending' && setSeenEnding(true)}
        closeLabel={t('common.close')}
        title={t('sessionTimeout.endingTitle')}
        description={e ? t('sessionTimeout.endingBody', { time: formatTime(deviceLocalIso(new Date(e.endsAt).toISOString()), i18n.language) }) : undefined}
        footer={<Button onClick={() => setSeenEnding(true)}>{t('sessionTimeout.ok')}</Button>}
      />
    </>
  );
}
