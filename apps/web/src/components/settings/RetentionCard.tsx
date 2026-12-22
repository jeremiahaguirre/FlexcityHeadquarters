'use client';

import Link from 'next/link';
import { type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { Field, Input } from '@/components/ui/Field';
import { api } from '@/lib/api';
import { useAction, useQuery } from '@/lib/useQuery';

type Key = 'notificationsDays' | 'emailLogDays' | 'familiesInactiveDays' | 'bookingsDays' | 'messagesDays' | 'surveysDays';
interface Retention extends Record<Key, number> { waiting?: boolean; limits: Record<Key, [number, number]> }
const KEYS: Key[] = ['notificationsDays', 'emailLogDays', 'familiesInactiveDays', 'bookingsDays', 'messagesDays', 'surveysDays'];

/** How long routine records are kept before they're deleted automatically. Deleting them sooner than now needs a second person. */
export function RetentionCard() {
  const { t } = useTranslation();
  const data = useQuery<Retention>('/api/settings/retention');
  const { run, busy } = useAction();
  if (data.error || !data.data) return null;
  const d = data.data;
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const r = await run('save', () => api<{ approval?: { id: string } | null }>('/api/settings/retention', { method: 'PUT', body: Object.fromEntries(KEYS.map((k) => [k, Number(f.get(k))])) }), (x) => t(x.approval ? 'retention.sent' : 'retention.saved'));
    if (r !== undefined) await data.reload();
  }
  return (
    <Card>
      <CardHeader title={t('retention.title')} description={t('retention.help')} />
      <CardBody className="pt-2">
        <form key={[...KEYS.map((k) => d[k]), d.waiting].join('-')} className="grid gap-4" onSubmit={(e) => void save(e)}>
          <div className="grid gap-4 sm:grid-cols-2">
            {KEYS.map((k) => (
              <Field key={k} label={t(`retention.${k}`)} hint={t('retention.range', { min: d.limits[k][0], max: d.limits[k][1] })}>
                {(p) => <Input {...p} name={k} type="number" min={d.limits[k][0]} max={d.limits[k][1]} defaultValue={d[k]} required />}
              </Field>
            ))}
          </div>
          {d.waiting ? <p className="text-small text-warn">{t('retention.waiting')} <Link href="/second-approvals" className="font-semibold underline">{t('dataExport.waitingLink')}</Link></p> : <p className="text-caption text-muted">{t('retention.sooner')}</p>}
          <p className="text-caption text-muted">{t('retention.fixed')}</p>
          <div><Button type="submit" size="sm" loading={busy === 'save'}>{t('common.save')}</Button></div>
        </form>
      </CardBody>
    </Card>
  );
}
