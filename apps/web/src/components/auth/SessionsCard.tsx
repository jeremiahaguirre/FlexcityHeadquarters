'use client';

import { LogOut, MonitorSmartphone } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { ErrorNotice } from '@/components/ui/ErrorNotice';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusPill } from '@/components/ui/StatusPill';
import { api } from '@/lib/api';
import { formatInstant, formatMoment } from '@/lib/format';
import { useAction, useQuery } from '@/lib/useQuery';

interface SignIns {
  /** How many at once this person may have. */
  most: number | null;
  sessions: Array<{ id: string; device: string | null; startedAt: string; lastActiveAt: string; current: boolean }>;
  /** Phones that still take quick punch though their sign-in is over. */
  devices: Array<{ id: string; device: string | null; rememberedAt: string; expiresAt: string }>;
}

/** Where the person is signed in, on their profile: end one, or all the others. */
export function SessionsCard() {
  const { t, i18n } = useTranslation();
  const list = useQuery<SignIns>('/api/me/sessions');
  const { run, busy } = useAction();
  const moment = (iso: string) => formatMoment(iso, i18n.language);
  const end = async (key: string, path: string, done: string) => {
    await run(key, () => api(path, { method: 'DELETE' }), done);
    await list.reload();
  };
  const { most = null, sessions = [], devices = [] } = list.data ?? {};
  const row = (id: string, device: string | null, detail: string, current: boolean, path: string, button: string, done: string) => {
    const name = device ?? t('sessions.unknownDevice');
    return (
      <li key={id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5">
        <span className="flex min-w-0 flex-1 basis-56 items-center gap-3">
          <MonitorSmartphone className="h-5 w-5 shrink-0 text-brand-text" aria-hidden="true" />
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-2 text-small font-semibold">
              {name}
              {current ? <StatusPill tone="ok">{t('sessions.current')}</StatusPill> : null}
            </span>
            <span className="text-caption text-muted">{detail}</span>
          </span>
        </span>
        {current ? null : (
          <Button size="sm" variant="ghost" aria-label={`${button}: ${name}, ${detail}`} loading={busy === id} onClick={() => void end(id, path, done)}>
            {button}
          </Button>
        )}
      </li>
    );
  };
  return (
    <Card>
      <CardHeader
        title={t('sessions.title')}
        description={most ? t('sessions.help', { count: most }) : undefined}
        action={
          sessions.length + devices.length > 1 ? (
            <Button size="sm" variant="secondary" icon={<LogOut className="h-4 w-4" aria-hidden="true" />} loading={busy === 'others'} onClick={() => void end('others', '/api/me/sessions', t('sessions.endedOthers'))}>
              {t('sessions.endOthers')}
            </Button>
          ) : undefined
        }
      />
      <CardBody className="pt-3">
        {list.error ? <ErrorNotice onRetry={list.reload} /> : !list.data ? <Skeleton className="h-16" /> : null}
        <ul className="divide-y divide-line">
          {sessions.map((s) => row(s.id, s.device, t('sessions.since', { start: moment(s.startedAt), last: moment(s.lastActiveAt) }), s.current, `/api/me/sessions/${s.id}`, t('sessions.end'), t('sessions.ended')))}
          {devices.map((d) => row(d.id, d.device, t('sessions.quickOnly', { date: formatInstant(d.expiresAt, i18n.language) }), false, `/api/me/quick-devices/${d.id}`, t('sessions.forget'), t('sessions.forgotten')))}
        </ul>
      </CardBody>
    </Card>
  );
}
