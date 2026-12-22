'use client';

import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { formatDate, formatTime } from '@/lib/format';
import { type QueuedPunch, clearPunches, deviceLocalIso, queuedPunches } from '@/lib/offlinePunches';
import { useSession } from '@/lib/session';

/** Signing out by hand, wherever the button is: punches saved on this phone and not sent are shown before they're deleted. */
export function useSignOutCheck(): { ask: () => void; dialog: ReactNode } {
  const { t, i18n } = useTranslation();
  const { me, signOut } = useSession();
  const [unsent, setUnsent] = useState<QueuedPunch[] | null>(null);
  const ask = () => {
    const kept = me ? queuedPunches(me.id) : [];
    if (kept.length) setUnsent(kept);
    else void signOut();
  };
  const dialog = (
    <Dialog
      open={unsent !== null}
      onClose={() => setUnsent(null)}
      title={t('timeclock.offline.signOutTitle')}
      description={t('timeclock.offline.signOutBody', { count: unsent?.length ?? 0 })}
      closeLabel={t('common.close')}
      footer={
        <>
          <Button
            variant="danger"
            onClick={() => {
              if (me) clearPunches(me.id);
              setUnsent(null);
              void signOut();
            }}
          >
            {t('timeclock.offline.signOutDelete')}
          </Button>
          <Button onClick={() => setUnsent(null)}>{t('timeclock.offline.signOutStay')}</Button>
        </>
      }
    >
      <ul className="grid gap-1.5 text-small tabular-nums">
        {unsent?.map((p) => {
          const local = deviceLocalIso(p.occurredAt);
          return (
            <li key={p.clientId}>
              {t(p.kind === 'in' ? 'timeclock.offline.inAt' : 'timeclock.offline.outAt', { date: formatDate(local, i18n.language), time: formatTime(local, i18n.language) })}
              {p.place ? ` · ${p.place}` : ''}
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
  return { ask, dialog };
}
