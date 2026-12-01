'use client';

import { GraduationCap, Plus, UserPlus } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorNotice } from '@/components/ui/ErrorNotice';
import { Field, Input, Select } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { Skeleton } from '@/components/ui/Skeleton';
import { api } from '@/lib/api';
import { dateFormat, formatDate } from '@/lib/format';
import { hhmm, toMinutes } from '@/lib/programs';
import { useSession } from '@/lib/session';
import { plusDays, todayIso, useAction, useQuery } from '@/lib/useQuery';

interface LessonClass { id: string; name: string; level: string | null; facilityId: string; positionId: string; dayOfWeek: number; startMinute: number; endMinute: number; startsOn: string; endsOn: string; maxSwimmers: number; enrolled: number }

/**
 * Class lists for organizations that teach lessons without the Registration add-on: whoever plans
 * the schedule sets up a class (day, time, dates, size) and adds the swimmers; instructors then see
 * it on their Lessons page. With Registration on, Programs plans whole campaigns instead.
 */
export default function LessonClassesPage() {
  const { t, i18n } = useTranslation();
  const lng = i18n.language;
  const { can, me } = useSession();
  const classes = useQuery<LessonClass[]>(can('schedule.write') ? '/api/lessons/classes' : null);
  const facilities = useQuery<Array<{ id: string; name: string }>>('/api/facilities');
  const positions = useQuery<Array<{ id: string; name: string; nameFr: string | null }>>('/api/positions');
  const { run, busy } = useAction();
  const [adding, setAdding] = useState(false);
  const [enrolling, setEnrolling] = useState<LessonClass | null>(null);
  const dow = (d: number) => dateFormat(lng, { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, 10, 1 + d)));
  const name = (list: Array<{ id: string; name: string; nameFr?: string | null }> | null | undefined, id: string) => {
    const x = list?.find((v) => v.id === id);
    return x ? (lng === 'fr-CA' && x.nameFr ? x.nameFr : x.name) : '';
  };

  async function addClass(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const s = (k: string) => String(f.get(k) ?? '').trim();
    const body = { facilityId: s('facility'), positionId: s('position'), name: s('name'), level: s('level') || null, dayOfWeek: Number(s('day')), startMinute: toMinutes(s('start')), endMinute: toMinutes(s('end')), startsOn: s('startsOn'), endsOn: s('endsOn'), maxSwimmers: Number(s('max') || 8) };
    if ((await run('class', () => api('/api/lessons/classes', { method: 'POST', body }), t('lessonClasses.added'))) !== undefined) {
      setAdding(false);
      await classes.reload();
    }
  }
  async function enrol(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!enrolling) return;
    const form = e.currentTarget;
    const f = new FormData(form);
    const body = { swimmerName: String(f.get('swimmer') ?? '').trim(), safetyNote: String(f.get('note') ?? '').trim() || null };
    if ((await run('enrol', () => api(`/api/lessons/classes/${enrolling.id}/enrollments`, { method: 'POST', body }), t('lessonClasses.enrolled', { name: body.swimmerName }))) !== undefined) {
      form.reset();
      await classes.reload();
      setEnrolling((c) => (c ? { ...c, enrolled: c.enrolled + 1 } : c));
    }
  }

  if (!can('schedule.write')) return <EmptyState icon={GraduationCap} title={t('lessonClasses.noAccess')}>{t('lessonClasses.noAccessBody')}</EmptyState>;

  return (
    <div className="grid gap-6">
      <PageHeader
        title={t('lessonClasses.title')}
        description={t('lessonClasses.description')}
        actions={<Button icon={<Plus className="h-4 w-4" aria-hidden="true" />} onClick={() => setAdding(true)}>{t('lessonClasses.add')}</Button>}
      />
      {me?.features?.registration ? <p className="rounded-xl bg-surface px-4 py-3 text-small">{t('lessonClasses.registrationOn')} <Link href="/manage/programs" className="font-semibold text-brand-text hover:underline">{t('lessonClasses.openPrograms')}</Link></p> : null}
      <Card>
        <CardHeader title={t('lessonClasses.list')} />
        <CardBody className="pt-2">
          {classes.error ? <ErrorNotice onRetry={() => void classes.reload()} /> : !classes.data ? <Skeleton className="h-32" /> : !classes.data.length ? (
            <EmptyState icon={GraduationCap} title={t('lessonClasses.empty')}>{t('lessonClasses.emptyBody')}</EmptyState>
          ) : (
            <ul className="divide-y divide-line text-small">
              {classes.data.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <span className="min-w-0">
                    <span className="font-semibold">{c.name}</span>{c.level ? ` · ${c.level}` : ''}
                    <span className="block text-caption text-muted">{dow(c.dayOfWeek)} {hhmm(c.startMinute)}–{hhmm(c.endMinute)} · {formatDate(`${c.startsOn}T12:00:00`, lng, 'dated')} – {formatDate(`${c.endsOn}T12:00:00`, lng, 'dated')} · {name(facilities.data, c.facilityId)} · {name(positions.data, c.positionId)}</span>
                  </span>
                  <span className="flex items-center gap-3">
                    <span className="tabular-nums text-muted">{t('lessonClasses.count', { enrolled: c.enrolled, max: c.maxSwimmers })}</span>
                    <Button size="sm" variant="secondary" icon={<UserPlus className="h-4 w-4" aria-hidden="true" />} disabled={c.enrolled >= c.maxSwimmers} onClick={() => setEnrolling(c)}>{t('lessonClasses.addSwimmer')}</Button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>
      <Dialog open={adding} onClose={() => setAdding(false)} title={t('lessonClasses.add')} description={t('lessonClasses.addHelp')} closeLabel={t('common.cancel')}>
        {!facilities.data || !positions.data ? <Skeleton className="h-32" /> : (
          <form className="grid gap-4" onSubmit={(e) => void addClass(e)}>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('lessonClasses.name')}>{(p) => <Input {...p} name="name" required minLength={2} maxLength={80} placeholder={t('lessonClasses.namePlaceholder')} />}</Field>
              <Field label={t('lessonClasses.level')} hint={t('common.optional')}>{(p) => <Input {...p} name="level" maxLength={40} />}</Field>
              <Field label={t('lessonClasses.facility')}>{(p) => <Select {...p} name="facility" required>{facilities.data!.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</Select>}</Field>
              <Field label={t('lessonClasses.position')} hint={t('lessonClasses.positionHint')}>{(p) => <Select {...p} name="position" required>{positions.data!.map((x) => <option key={x.id} value={x.id}>{lng === 'fr-CA' && x.nameFr ? x.nameFr : x.name}</option>)}</Select>}</Field>
              <Field label={t('lessonClasses.day')}>{(p) => <Select {...p} name="day" defaultValue="6">{[1, 2, 3, 4, 5, 6, 0].map((d) => <option key={d} value={d}>{dow(d)}</option>)}</Select>}</Field>
              <Field label={t('lessonClasses.max')}>{(p) => <Input {...p} name="max" type="number" min={1} max={40} defaultValue={8} />}</Field>
              <Field label={t('lessonClasses.start')}>{(p) => <Input {...p} name="start" type="time" required defaultValue="10:00" />}</Field>
              <Field label={t('lessonClasses.end')}>{(p) => <Input {...p} name="end" type="time" required defaultValue="10:45" />}</Field>
              <Field label={t('lessonClasses.startsOn')}>{(p) => <Input {...p} name="startsOn" type="date" required defaultValue={todayIso()} />}</Field>
              <Field label={t('lessonClasses.endsOn')}>{(p) => <Input {...p} name="endsOn" type="date" required defaultValue={plusDays(todayIso(), 56)} />}</Field>
            </div>
            <Button type="submit" loading={busy === 'class'} className="justify-self-start">{t('lessonClasses.add')}</Button>
          </form>
        )}
      </Dialog>
      <Dialog open={!!enrolling} onClose={() => setEnrolling(null)} title={t('lessonClasses.addSwimmerTo', { name: enrolling?.name ?? '' })} description={enrolling ? t('lessonClasses.count', { enrolled: enrolling.enrolled, max: enrolling.maxSwimmers }) : undefined} closeLabel={t('common.close')}>
        <form className="grid gap-4" onSubmit={(e) => void enrol(e)}>
          <Field label={t('lessonClasses.swimmer')}>{(p) => <Input {...p} name="swimmer" required minLength={2} maxLength={80} />}</Field>
          <Field label={t('lessonClasses.safetyNote')} hint={t('lessonClasses.safetyNoteHint')}>{(p) => <Input {...p} name="note" maxLength={200} />}</Field>
          <Button type="submit" loading={busy === 'enrol'} className="justify-self-start">{t('lessonClasses.addSwimmer')}</Button>
        </form>
      </Dialog>
    </div>
  );
}
