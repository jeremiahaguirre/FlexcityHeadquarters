'use client';

import { BadgeCheck, ChevronLeft, CreditCard, Pencil, Plus, Search, ShieldAlert, Ticket, UserPlus, Users } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { Field, Input, Select, Textarea } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusPill } from '@/components/ui/StatusPill';
import { ApiError, api } from '@/lib/api';
import { type Fee, type LessonSet, ageLabel, ageRange, earlyOnly, hhmm, householdBody, memberBody, money, paymentMethodsFor } from '@/lib/programs';
import { useSession } from '@/lib/session';
import { useAction, useQuery } from '@/lib/useQuery';
import { useToast } from '@/components/ui/Toast';
import { dateFormat, formatInstant } from '@/lib/format';
import { errorText } from '@/lib/apiError';

interface Member { id: string; role: 'GUARDIAN' | 'CHILD' | 'ADULT'; firstName: string; lastName: string; dateOfBirth: string | null; ageMonths: number | null; email: string | null; phone: string | null; safetyNote: string | null; photoConsent?: boolean }
interface Family {
  id: string; name: string; address: string | null; emergencyName: string | null; emergencyPhone: string | null; memberUntil: string | null;
  members: Member[];
  enrollments: Array<{ id: string; memberId: string | null; swimmerName: string; status: 'ENROLLED' | 'WAITLISTED' | 'CANCELLED'; priceCents: number | null; paid?: boolean; attendance?: { present: number; absent: number; excused: number; missed: string[] }; set: { name: string; startsOn: string; endsOn: string; daysOfWeek: number[]; startMinute: number } }>;
  sales: Array<{ id: string; description: string; priceCents: number; validFrom: string | null; validTo: string | null; paymentMethod: string; refundedAt: string | null; createdAt: string; feeId: string | null }>;
}
interface Offering { id: string; name: string; kind: string; registrationOpen: boolean; registrationOpensAt: string | null; sets: LessonSet[] }

/** Member services: families on file, registrations, memberships and drop-ins. */
export default function MembersPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <Members />
    </Suspense>
  );
}

function Members() {
  const id = useSearchParams().get('id');
  return id ? <FamilyView id={id} /> : <FamilySearch />;
}

function FamilySearch() {
  const { t, i18n } = useTranslation();
  const { can } = useSession();
  const router = useRouter();
  const [q, setQ] = useState('');
  const list = useQuery<Array<{ id: string; name: string; members: Array<{ id: string; role: string; name: string; ageMonths: number | null; phone: string | null }> }>>(`/api/households?q=${encodeURIComponent(q)}`);
  const fees = useQuery<Fee[]>('/api/fees');
  const summary = useQuery<{ count: number; totalCents: number; byMethod: Record<string, number>; refunds?: { count: number; totalCents: number }; byCashier?: Array<{ userId: string; name: string; count: number; totalCents: number; refundedCents: number }> }>('/api/sales/summary');
  const { run, busy } = useAction();
  const [adding, setAdding] = useState(false);
  const [rows, setRows] = useState<Array<{ role: Member['role'] }>>([{ role: 'GUARDIAN' }, { role: 'CHILD' }]);
  const [dropIn, setDropIn] = useState(false);

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const s = (k: string) => String(f.get(k) ?? '').trim() || null;
    const members = rows.map((r, i) => ({ role: r.role, firstName: s(`first${i}`), lastName: s(`last${i}`) ?? s('name'), dateOfBirth: s(`dob${i}`), phone: s(`phone${i}`), email: s(`email${i}`), safetyNote: s(`note${i}`) })).filter((m) => m.firstName);
    const r = await run('family', () => api<{ id: string }>('/api/households', { method: 'POST', body: { name: s('name'), address: s('address'), emergencyName: s('emName'), emergencyPhone: s('emPhone'), members } }), t('members.familyAdded'));
    if (r) router.push(`/members?id=${r.id}`);
  }
  async function sellDropIn(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if ((await run('drop', () => api('/api/sales', { method: 'POST', body: { feeId: String(f.get('fee')), paymentMethod: String(f.get('pay')) } }), t('members.sold'))) !== undefined) {
      setDropIn(false);
      await summary.reload();
    }
  }
  const quick = (fees.data ?? []).filter((x) => x.active && (x.kind === 'DROP_IN' || x.kind === 'PASS'));
  return (
    <div className="grid gap-6">
      <PageHeader
        title={t('members.title')}
        description={t('members.description')}
        actions={
          <>
            <Button variant="secondary" icon={<Ticket className="h-4 w-4" aria-hidden="true" />} disabled={!quick.length} onClick={() => setDropIn(true)}>{t('members.dropIn')}</Button>
            <Button icon={<UserPlus className="h-4 w-4" aria-hidden="true" />} onClick={() => setAdding(true)}>{t('members.newFamily')}</Button>
          </>
        }
      />
      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <Card>
          <CardBody className="grid gap-4">
            <Field label={t('members.search')}>{(p) => <Input {...p} value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('members.searchPlaceholder')} />}</Field>
            {!list.data ? <Skeleton className="h-32" /> : !list.data.length ? (
              <EmptyState icon={Search} title={q ? t('members.noMatch') : t('members.noFamilies')}>{t('members.noFamiliesHelp')}</EmptyState>
            ) : (
              <ul className="divide-y divide-line">
                {list.data.map((h) => (
                  <li key={h.id}>
                    <Link href={`/members?id=${h.id}`} className="block rounded-lg py-3 hover:bg-surface/60">
                      <span className="font-semibold">{h.name}</span>
                      <span className="block text-caption text-muted">{h.members.map((m) => `${m.name}${m.ageMonths !== null && m.role === 'CHILD' ? ` (${ageLabel(m.ageMonths, t)})` : ''}`).join(' · ')}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title={t('members.today')} />
          <CardBody className="grid gap-1 pt-2 text-small">
            {!summary.data ? <Skeleton className="h-16" /> : (
              <>
                <p className="text-title tabular-nums">{money(summary.data.totalCents, i18n.language)}</p>
                <p className="text-caption text-muted">{t('members.salesCount', { count: summary.data.count })}</p>
                {Object.entries(summary.data.byMethod).map(([m, c]) => <p key={m} className="flex justify-between"><span>{t(`members.pay.${m}`)}</span><span className="tabular-nums">{money(c, i18n.language)}</span></p>)}
                {summary.data.refunds?.count ? <p className="flex justify-between text-danger"><span>{t('members.refundsToday', { count: summary.data.refunds.count })}</span><span className="tabular-nums">−{money(summary.data.refunds.totalCents, i18n.language)}</span></p> : null}
                {summary.data.byCashier?.length ? (
                  <div className="mt-2 grid gap-0.5 border-t border-line pt-2 text-caption">
                    <p className="font-semibold">{t('members.byCashier')}</p>
                    {summary.data.byCashier.map((c) => <p key={c.userId} className="flex justify-between"><span>{c.name}</span><span className="tabular-nums">{money(c.totalCents, i18n.language)}{c.refundedCents ? ` (${t('members.refundedAmount', { amount: money(c.refundedCents, i18n.language) })})` : ''}</span></p>)}
                  </div>
                ) : null}
              </>
            )}
          </CardBody>
        </Card>
      </div>

      <OnlineSignups />
      <GuardianRequests />

      <Dialog open={adding} onClose={() => setAdding(false)} title={t('members.newFamily')} description={t('members.newFamilyHelp')} closeLabel={t('common.cancel')}>
        <form className="grid gap-4" onSubmit={(e) => void create(e)}>
          <Field label={t('members.familyName')}>{(p) => <Input {...p} name="name" required minLength={2} maxLength={80} />}</Field>
          <Field label={t('members.address')} hint={t('common.optional')}>{(p) => <Input {...p} name="address" maxLength={200} />}</Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('members.emergencyName')}>{(p) => <Input {...p} name="emName" maxLength={80} />}</Field>
            <Field label={t('members.emergencyPhone')}>{(p) => <Input {...p} name="emPhone" type="tel" maxLength={30} />}</Field>
          </div>
          {rows.map((r, i) => (
            <fieldset key={i} className="grid gap-3 rounded-xl border border-line p-3">
              <legend className="px-1 text-small font-semibold">{t(`members.role.${r.role}`)}</legend>
              <div className="grid grid-cols-2 gap-3">
                <Field label={t('members.first')}>{(p) => <Input {...p} name={`first${i}`} maxLength={60} required={i === 0} />}</Field>
                <Field label={t('members.last')} hint={t('members.lastHint')}>{(p) => <Input {...p} name={`last${i}`} maxLength={60} />}</Field>
                {r.role === 'CHILD' ? (
                  <>
                    <Field label={t('members.dob')}>{(p) => <Input {...p} name={`dob${i}`} type="date" required />}</Field>
                    <Field label={t('members.safetyNote')} hint={t('members.safetyHint')}>{(p) => <Input {...p} name={`note${i}`} maxLength={200} />}</Field>
                  </>
                ) : (
                  <>
                    <Field label={t('members.phone')}>{(p) => <Input {...p} name={`phone${i}`} type="tel" maxLength={30} />}</Field>
                    <Field label={t('members.email')}>{(p) => <Input {...p} name={`email${i}`} type="email" maxLength={160} />}</Field>
                  </>
                )}
              </div>
            </fieldset>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" aria-hidden="true" />} onClick={() => setRows((x) => [...x, { role: 'CHILD' }])}>{t('members.addChild')}</Button>
            <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" aria-hidden="true" />} onClick={() => setRows((x) => [...x, { role: 'GUARDIAN' }])}>{t('members.addGuardian')}</Button>
          </div>
          <Button type="submit" loading={busy === 'family'} className="justify-self-start">{t('members.saveFamily')}</Button>
        </form>
      </Dialog>

      <Dialog open={dropIn} onClose={() => setDropIn(false)} title={t('members.dropIn')} closeLabel={t('common.cancel')}>
        <form className="grid gap-4" onSubmit={(e) => void sellDropIn(e)}>
          <Field label={t('members.what')}>{(p) => <Select {...p} name="fee">{quick.map((x) => <option key={x.id} value={x.id}>{x.name} · {money(x.priceCents, i18n.language)}</option>)}</Select>}</Field>
          <Field label={t('members.payment')}>{(p) => <Select {...p} name="pay">{paymentMethodsFor(can('fees.manage')).map((m) => <option key={m} value={m}>{t(`members.pay.${m}`)}</option>)}</Select>}</Field>
          <Button type="submit" loading={busy === 'drop'} icon={<CreditCard className="h-4 w-4" aria-hidden="true" />} className="justify-self-start">{t('members.charge')}</Button>
        </form>
      </Dialog>
    </div>
  );
}

/** Who got a freed spot: a waitlisted family to call for payment, or a request to add a guardian, only to decide. */
interface NextInLine { promoted?: { swimmerName: string } | null; heldByRequest?: { requester: string; participant: string } | null; registered?: { swimmerName: string; status: string } | null }
function useTellNext() {
  const { t } = useTranslation();
  const toast = useToast();
  return (r: NextInLine | undefined) => {
    // The child, given the place the request held after the family had cancelled.
    if (r?.registered) toast(t(r.registered.status === 'WAITLISTED' ? 'members.guardianRegisteredWaiting' : 'members.guardianRegistered', { name: r.registered.swimmerName }), 'ok');
    if (r?.promoted) toast(t('members.promoted', { name: r.promoted.swimmerName }), 'ok');
    if (r?.heldByRequest) toast(t('members.heldByRequest', { name: r.heldByRequest.requester, participant: r.heldByRequest.participant }), 'ok');
  };
}

/**
 * Someone signed up a child who is already registered, with an address not on the family's file
 * (SEC-27): no second registration. Member services approve or reject adding them as a guardian.
 * The family on file is emailed a link to answer too, only when member services registered them:
 * a first sign-up made online may itself be the stranger's, and the list says so.
 */
function GuardianRequests() {
  const { t, i18n } = useTranslation();
  const q = useQuery<Array<{ id: string; reference: string; requester: string; email: string; phone: string; participant: string; typedName: string | null; birthDate: string | null; onFile: { name: string; birthDate: string | null } | null; nameDiffers: boolean; set: string; householdId: string; family: string[]; familyChecked: boolean; familyAsked: boolean; familyRefused: boolean; registrationCancelled: boolean; differentChild: boolean; birthDateMissing: boolean; holdsSpot: boolean; spotTakenAt: string | null; childStatus: string | null; createdAt: string }>>('/api/guardian-requests');
  const { run, busy } = useAction();
  const tellNext = useTellNext();
  const born = (d: string) => dateFormat(i18n.language, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(d));
  if (!q.data || !q.data.length) return null;
  const decide = (id: string, decision: 'approve' | 'reject') =>
    void run(`${decision}-${id}`, () => api<NextInLine>(`/api/guardian-requests/${id}/${decision}`, { method: 'POST' }), t(decision === 'approve' ? 'members.guardianApproved' : 'members.guardianRejected')).then((r) => {
      tellNext(r);
      return q.reload();
    });
  return (
    <Card>
      <CardHeader title={t('members.guardianRequests', { count: q.data.length })} description={t('members.guardianRequestsHelp')} />
      <CardBody className="pt-2">
        <ul className="divide-y divide-line text-small">
          {q.data.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <Link href={`/members?id=${r.householdId}`} className="min-w-0 hover:underline">
                <span className="font-semibold">{t('members.guardianFor', { name: r.requester, participant: r.participant })}</span>
                {r.birthDate ? <span className="block text-caption">{t('members.guardianTyped', { name: r.typedName ?? r.participant, date: born(r.birthDate) })}</span> : null}
                {r.onFile?.birthDate ? <span className="block text-caption">{t('members.guardianOnFile', { name: r.onFile.name, date: born(r.onFile.birthDate) })}</span> : null}
                <span className="block text-caption text-muted">{r.set} · {r.reference} · {r.email} · {r.phone} · {dateFormat(i18n.language, { dateStyle: 'medium' }).format(new Date(r.createdAt))}</span>
                {r.spotTakenAt ? <span className="block text-caption font-semibold text-warn">{t(r.childStatus === 'ENROLLED' ? 'members.guardianSpotTakenOwn' : 'members.guardianSpotTaken', { participant: r.participant, date: dateFormat(i18n.language, { dateStyle: 'medium' }).format(new Date(r.spotTakenAt)) })}</span> : null}
                {r.familyRefused ? <span className="block text-caption text-warn">{t('members.guardianFamilyRefused')}</span> : null}
                {r.familyRefused && r.holdsSpot && r.childStatus === 'WAITLISTED' ? <span className="block text-caption text-warn">{t('members.guardianRefusedWaiting', { participant: r.participant })}</span> : null}
                {!r.familyChecked && !r.registrationCancelled && !r.differentChild ? <span className="block text-caption text-warn">{t('members.guardianUnchecked', { family: r.family.join(', ') })}</span> : null}
                {r.birthDateMissing ? <span className="block text-caption text-warn">{t('members.guardianNoBirthDate', { participant: r.participant })}</span> : null}
                {r.nameDiffers ? <span className="block text-caption text-warn">{t(r.holdsSpot ? 'members.guardianNameDiffers' : 'members.guardianNameDiffersWaiting')}</span> : null}
                {r.differentChild && r.registrationCancelled && !r.familyRefused ? <span className="block text-caption text-warn">{t('members.guardianDatesDifferCancelled')}</span> : null}
                {r.registrationCancelled && r.familyRefused ? <span className="block text-caption text-warn">{t(r.holdsSpot ? 'members.guardianCancelledRefused' : 'members.guardianCancelledRefusedWaiting')}</span> : null}
                {r.differentChild && !r.registrationCancelled ? (
                  <>
                    <span className="block text-caption text-warn">{t('members.guardianDatesDiffer')}</span>
                    <span className="block text-caption text-warn">{t(r.familyRefused ? (r.holdsSpot ? 'members.guardianOtherChildRefused' : 'members.guardianOtherChildRefusedWaiting') : r.holdsSpot ? 'members.guardianOtherChild' : 'members.guardianOtherChildWaiting')}</span>
                    <span className="block text-caption text-warn">{t(r.familyRefused ? 'members.guardianSameChildRefused' : 'members.guardianSameChild')}</span>
                  </>
                ) : null}
                {r.registrationCancelled && !r.familyRefused ? <span className="block text-caption text-warn">{t(r.holdsSpot ? 'members.guardianRegistrationCancelled' : 'members.guardianCancelledWaiting', { participant: r.participant })}</span> : null}
                {r.familyAsked && !r.familyRefused ? <span className="block text-caption text-muted">{t('members.guardianFamilyAsked')}</span> : null}
              </Link>
              <span className="flex gap-2">
                {r.familyRefused ? null : <Button size="sm" loading={busy === `approve-${r.id}`} onClick={() => decide(r.id, 'approve')}>{t(r.registrationCancelled ? 'members.guardianApproveRegister' : r.differentChild ? 'members.guardianRegisterOther' : 'members.guardianApprove')}</Button>}
                <Button size="sm" variant="ghost" loading={busy === `reject-${r.id}`} onClick={() => decide(r.id, 'reject')}>{t(r.familyRefused ? 'members.guardianFreeSpot' : 'members.guardianReject')}</Button>
              </span>
            </li>
          ))}
        </ul>
      </CardBody>
    </Card>
  );
}

/** Families who signed up on the public page: take payment for confirmed spots. */
function OnlineSignups() {
  const { t, i18n } = useTranslation();
  const { can } = useSession();
  const q = useQuery<Array<{ id: string; reference: string | null; source?: string; swimmerName: string; householdId: string; status: string; priceCents: number | null; set: string; createdAt: string; paid: boolean }>>('/api/online-registrations');
  const { run, busy } = useAction();
  const [pay, setPay] = useState<string>('DEBIT');
  const due = (q.data ?? []).filter((r) => !r.paid && r.status === 'ENROLLED');
  if (!q.data || !q.data.length) return null;
  return (
    <Card>
      <CardHeader title={t('members.toPay', { count: due.length })} description={t('members.toPayHelp')} action={<div className="w-40"><Select aria-label={t('members.payment')} value={pay} onChange={(e) => setPay(e.target.value)}>{paymentMethodsFor(can('fees.manage')).map((m) => <option key={m} value={m}>{t(`members.pay.${m}`)}</option>)}</Select></div>} />
      <CardBody className="pt-2">
        {!due.length ? <p className="text-small text-muted">{t('members.toPayNone')}</p> : (
          <ul className="divide-y divide-line text-small">
            {due.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <Link href={`/members?id=${r.householdId}`} className="min-w-0 hover:underline"><span className="font-semibold">{r.swimmerName}</span><span className="block text-caption text-muted">{r.set} · {r.source === 'ONLINE' ? r.reference : t('members.fromDesk')} · {dateFormat(i18n.language, { dateStyle: 'medium' }).format(new Date(r.createdAt))}</span></Link>
                <Button size="sm" loading={busy === r.id} icon={<CreditCard className="h-4 w-4" aria-hidden="true" />} onClick={() => void run(r.id, () => api(`/api/online-registrations/${r.id}/pay`, { method: 'POST', body: { paymentMethod: pay } }), t('members.sold')).then(() => q.reload())}>{t('members.takePayment', { price: money(r.priceCents, i18n.language) })}</Button>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

/**
 * Puts a waiting child ahead of the line, on purpose: shows first whose spot they get, or that they
 * only go first in line, and who they pass; asks why (kept in the audit log). When another person's
 * request lost its spot, stays open with who to call: they may have been told it was theirs.
 */
interface PassPlan { free: boolean; takes: { id: string; requester: string; phone: string; participant: string; own: boolean; childHasSpot: boolean } | null; ahead: Array<{ name: string; requester: string | null; own: boolean }>; seen: string }
function PassLine({ id, name, onDone, onClose }: { id: string; name: string; onDone: () => Promise<void>; onClose: () => void }) {
  const { t } = useTranslation();
  const q = useQuery<PassPlan>(`/api/registrations/${id}/pass-line`);
  const { run, busy } = useAction();
  const [call, setCall] = useState<PassPlan['takes']>(null);
  if (call)
    return (
      <div className="grid gap-4 text-small">
        <p className="rounded-xl bg-warn-bg p-4 text-warn">
          <span className="block font-semibold">{t('members.passCall', { requester: call.requester, phone: call.phone })}</span>
          {t(call.childHasSpot ? 'members.guardianCallOwn' : 'members.guardianCall', { participant: call.participant })}
        </p>
        <p className="text-muted">{t('members.passCallLater')}</p>
        <Button className="justify-self-start" onClick={onClose}>{t('common.close')}</Button>
      </div>
    );
  if (q.error) return <p className="text-small text-warn">{errorText(t, q.error)}</p>;
  if (!q.data) return <Skeleton className="h-32" />;
  const { free, takes, ahead, seen } = q.data;
  if (!free && !takes && !ahead.length) return <p className="text-small">{t('errors.ALREADY_FIRST')}</p>;
  const names = takes ? { name, requester: takes.requester, participant: takes.participant } : { name };
  return (
    <form
      className="grid gap-4 text-small"
      onSubmit={(e) => {
        e.preventDefault();
        const reason = String(new FormData(e.currentTarget).get('why')).trim();
        void run('pass', () => api<{ status: string }>(`/api/registrations/${id}/pass-line`, { method: 'POST', body: { reason, seen } }), t(free || takes ? 'members.passedSpot' : 'members.passedFirst', { name })).then(async (r) => {
          // Refused: the line may have changed. Show who is affected now.
          if (!r) return q.reload();
          await onDone();
          if (takes && !takes.own) setCall(takes);
          else onClose();
        });
      }}
    >
      <p className="rounded-xl bg-warn-bg p-4 text-warn">{t(takes ? (takes.own ? 'members.passOwn' : takes.childHasSpot ? 'members.passTakesSpare' : 'members.passTakesOnly') : free ? 'members.passFree' : 'members.passFirst', names)}</p>
      {ahead.length ? (
        <div>
          <p className="font-semibold">{t('members.passAhead', { count: ahead.length })}</p>
          <ul className="list-disc pl-5">{ahead.map((x, i) => <li key={i}>{x.requester ? t(x.own ? 'members.passAheadOwn' : 'members.passAheadRequest', { name: x.name, requester: x.requester }) : x.name}</li>)}</ul>
          <p className="text-caption text-muted">{t('members.passAheadHelp')}</p>
        </div>
      ) : null}
      <Field label={t('members.passWhy')} hint={t('members.passWhyHelp')}>{(p) => <Input {...p} name="why" required minLength={3} maxLength={200} />}</Field>
      <Button type="submit" loading={busy === 'pass'} className="justify-self-start">{t(takes || free ? 'members.passGive' : 'members.passPutFirst')}</Button>
    </form>
  );
}

function FamilyView({ id }: { id: string }) {
  const { t, i18n } = useTranslation();
  const { can } = useSession();
  /** A refund or a cancellation waiting for its reason (SEC-28). */
  const [moneyBack, setMoneyBack] = useState<{ kind: 'refund' | 'cancel'; id: string } | null>(null);
  const lng = i18n.language;
  const toast = useToast();
  const tellNext = useTellNext();
  const fam = useQuery<Family>(`/api/households/${id}`);
  const fees = useQuery<Fee[]>('/api/fees');
  const { run, busy } = useAction();
  const [registering, setRegistering] = useState<Member | null>(null);
  const offers = useQuery<Offering[]>(registering ? `/api/offerings?memberId=${registering.id}` : null);
  const [selling, setSelling] = useState(false);
  const [override, setOverride] = useState<{ set: LessonSet; pay: string; early?: boolean } | null>(null);
  const [pay, setPay] = useState<string>('DEBIT');
  const [editingFamily, setEditingFamily] = useState(false);
  /** The member being edited, or a role to add someone new. */
  const [memberForm, setMemberForm] = useState<Member | { role: Member['role'] } | null>(null);
  const [paying, setPaying] = useState<Family['enrollments'][number] | null>(null);
  /** A waiting registration to put ahead of the line. */
  const [passing, setPassing] = useState<Family['enrollments'][number] | null>(null);
  const [early, setEarly] = useState<{ set: LessonSet; opensAt: string } | null>(null);
  const date = (d: string | null) => (d ? formatInstant(d, lng) : '—');
  const dow = (d: number) => dateFormat(lng, { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, 10, 1 + d)));

  async function register(set: LessonSet, ageOverride?: string, isEarly = false) {
    try {
      const r = await api<{ status: string; priceCents: number }>('/api/registrations', { method: 'POST', body: { setId: set.id, memberId: registering!.id, paymentMethod: pay, ...(ageOverride ? { ageOverride } : {}), ...(isEarly ? { early: true } : {}) } });
      toast(r.status === 'WAITLISTED' ? t('members.waitlisted') : t('members.registered', { price: money(r.priceCents, lng) }), 'ok');
      setRegistering(null);
      setOverride(null);
      setEarly(null);
      await fam.reload();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'AGE_OUTSIDE_LEVEL') { setEarly(null); setOverride({ set, pay, early: isEarly }); }
      else toast(errorText(t, e), 'warn');
    }
  }
  async function saveFamily(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if ((await run('family', () => api(`/api/households/${id}`, { method: 'PATCH', body: householdBody(new FormData(e.currentTarget)) }), t('members.familySaved'))) !== undefined) {
      setEditingFamily(false);
      await fam.reload();
    }
  }
  async function saveMember(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const existing = memberForm && 'id' in memberForm ? memberForm : null;
    const body = memberBody(new FormData(e.currentTarget));
    const done = existing
      ? await run('member', () => api(`/api/households/${id}/members/${existing.id}`, { method: 'PATCH', body }), t('members.memberSaved'))
      : await run('member', () => api(`/api/households/${id}/members`, { method: 'POST', body }), t('members.memberAdded'));
    if (done !== undefined) {
      setMemberForm(null);
      await fam.reload();
    }
  }
  async function takePayment(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const paymentMethod = String(new FormData(e.currentTarget).get('pay'));
    if ((await run('pay', () => api(`/api/online-registrations/${paying!.id}/pay`, { method: 'POST', body: { paymentMethod } }), t('members.sold'))) !== undefined) {
      setPaying(null);
      await fam.reload();
    }
  }
  async function sell(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = { feeId: String(f.get('fee')), householdId: id, memberId: String(f.get('member') || '') || null, startsOn: String(f.get('starts') || '') || undefined, paymentMethod: String(f.get('pay')) };
    if ((await run('sell', () => api('/api/sales', { method: 'POST', body }), t('members.sold'))) !== undefined) {
      setSelling(false);
      await fam.reload();
    }
  }

  if (!fam.data) return <Skeleton className="h-96" />;
  const h = fam.data;
  const guardians = h.members.filter((m) => m.role !== 'CHILD');
  return (
    <div className="grid gap-6">
      <Link href="/members" className="inline-flex items-center gap-1 text-small font-semibold text-brand-text hover:underline"><ChevronLeft className="h-4 w-4" aria-hidden="true" />{t('members.title')}</Link>
      <PageHeader
        title={h.name}
        description={h.emergencyName ? t('members.emergency', { name: h.emergencyName, phone: h.emergencyPhone ?? '' }) : undefined}
        actions={
          <>
            <Button variant="secondary" icon={<Pencil className="h-4 w-4" aria-hidden="true" />} onClick={() => setEditingFamily(true)}>{t('members.editFamily')}</Button>
            <Button variant="secondary" icon={<UserPlus className="h-4 w-4" aria-hidden="true" />} onClick={() => setMemberForm({ role: 'CHILD' })}>{t('members.addMember')}</Button>
            {h.memberUntil ? <StatusPill tone="ok" icon={<BadgeCheck className="h-3.5 w-3.5" aria-hidden="true" />}>{t('members.memberUntil', { date: date(h.memberUntil) })}</StatusPill> : <StatusPill tone="neutral">{t('members.notMember')}</StatusPill>}
            <Button variant="secondary" icon={<CreditCard className="h-4 w-4" aria-hidden="true" />} onClick={() => setSelling(true)}>{t('members.sell')}</Button>
          </>
        }
      />
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {h.members.map((m) => (
          <Card key={m.id}>
            <CardBody className="grid gap-2">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-semibold">{m.firstName} {m.lastName}</p>
                  <p className="text-caption text-muted">{t(`members.role.${m.role}`)}{m.ageMonths !== null ? ` · ${ageLabel(m.ageMonths, t)}` : ''}{m.phone ? ` · ${m.phone}` : ''}</p>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="ghost" icon={<Pencil className="h-4 w-4" aria-hidden="true" />} aria-label={t('members.editMemberOne', { name: m.firstName })} onClick={() => setMemberForm(m)}>{t('common.edit')}</Button>
                  {m.role !== 'GUARDIAN' || m.ageMonths !== null ? <Button size="sm" onClick={() => setRegistering(m)}>{t('members.register')}</Button> : null}
                </div>
              </div>
              {m.safetyNote ? <p className="flex items-center gap-1.5 rounded-lg bg-warn-bg px-2 py-1 text-caption text-warn"><ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />{m.safetyNote}</p> : null}
              {h.enrollments.filter((e) => e.memberId === m.id && e.status !== 'CANCELLED').map((e) => (
                <div key={e.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface px-2 py-1.5 text-caption">
                  <span><span className="font-semibold">{e.set.name}</span> · {e.set.daysOfWeek.map(dow).join(' ')} {hhmm(e.set.startMinute)} · {date(e.set.startsOn)}
                    {e.attendance && e.attendance.present + e.attendance.absent + e.attendance.excused > 0 ? (
                      <span className="block text-muted">
                        {t('members.attendance', { present: e.attendance.present, absent: e.attendance.absent, excused: e.attendance.excused })}
                        {e.attendance.missed.length ? ` · ${t('members.missedOn', { dates: e.attendance.missed.map((d) => date(d)).join(', ') })}` : ''}
                      </span>
                    ) : null}
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    {e.status === 'WAITLISTED' ? <><StatusPill tone="warn">{t('programs.waitlisted')}</StatusPill><button type="button" className="font-semibold text-brand-text hover:underline" onClick={() => setPassing(e)}>{t('members.pass')}</button></> : null}
                    {e.status === 'ENROLLED' && e.paid === false ? <button type="button" className="font-semibold text-brand-text hover:underline" onClick={() => setPaying(e)}>{t('members.takePaymentFor', { price: money(e.priceCents, lng) })}</button> : null}
                    <button type="button" className="font-semibold text-danger hover:underline" onClick={() => setMoneyBack({ kind: 'cancel', id: e.id })}>{t('members.cancel')}</button>
                  </span>
                </div>
              ))}
            </CardBody>
          </Card>
        ))}
      </div>
      <Card>
        <CardHeader title={t('members.history')} />
        <CardBody className="pt-1">
          {!h.sales.length ? <p className="text-small text-muted">{t('members.noSales')}</p> : (
            <ul className="divide-y divide-line text-small">
              {h.sales.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span><span className={s.refundedAt ? 'line-through' : 'font-semibold'}>{s.description.replace(/^[A-Z]: /, '')}</span><span className="block text-caption text-muted">{date(s.createdAt.slice(0, 10))} · {t(`members.pay.${s.paymentMethod}`)}{s.validTo && s.validTo !== s.validFrom ? ` · ${t('members.valid', { from: date(s.validFrom), to: date(s.validTo) })}` : ''}</span></span>
                  <span className="flex items-center gap-3"><span className="tabular-nums">{money(s.priceCents, lng)}</span>{s.refundedAt ? <StatusPill tone="neutral">{t('members.refunded')}</StatusPill> : <button type="button" className="text-caption font-semibold text-muted hover:underline" onClick={() => setMoneyBack({ kind: 'refund', id: s.id })}>{t('members.refund')}</button>}</span>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      <Dialog open={!!moneyBack} onClose={() => setMoneyBack(null)} title={moneyBack?.kind === 'cancel' ? t('members.cancelTitle') : t('members.refundTitle')} description={t('members.reasonHelp')} closeLabel={t('common.cancel')}>
        <form
          className="grid gap-4"
          onSubmit={(ev) => {
            ev.preventDefault();
            const reason = String(new FormData(ev.currentTarget).get('reason') ?? '').trim();
            const m = moneyBack!;
            const go = (): Promise<NextInLine> =>
              m.kind === 'cancel' ? api(`/api/registrations/${m.id}/cancel`, { method: 'POST', body: { refund: true, reason } }) : api(`/api/sales/${m.id}/refund`, { method: 'POST', body: { reason } });
            void run('moneyBack', go, m.kind === 'cancel' ? t('members.cancelled') : t('members.refundDone')).then(async (r) => {
              if (r === undefined) return;
              setMoneyBack(null);
              tellNext(r);
              await fam.reload();
            });
          }}
        >
          <Field label={t('members.reason')}>{(p) => <Textarea {...p} name="reason" rows={2} required minLength={5} maxLength={300} />}</Field>
          <Button type="submit" loading={busy === 'moneyBack'}>{moneyBack?.kind === 'cancel' ? t('members.cancelAndRefund') : t('members.refund')}</Button>
        </form>
      </Dialog>

      <Dialog open={!!registering} onClose={() => { setRegistering(null); setOverride(null); }} title={t('members.registerTitle', { name: registering?.firstName ?? '' })} description={registering?.ageMonths != null ? t('members.registerHelp', { age: ageLabel(registering.ageMonths, t) }) : undefined} closeLabel={t('common.close')}>
        <div className="grid gap-4">
          <Field label={t('members.payment')}>{(p) => <Select {...p} value={pay} onChange={(e) => setPay(e.target.value)}>{paymentMethodsFor(can('fees.manage')).map((m) => <option key={m} value={m}>{t(`members.pay.${m}`)}</option>)}</Select>}</Field>
          {override ? (
            <form className="grid gap-3 rounded-xl bg-warn-bg p-4" onSubmit={(e) => { e.preventDefault(); void register(override.set, String(new FormData(e.currentTarget).get('why')), override.early); }}>
              <p className="text-small font-semibold text-warn">{t('members.ageOutside', { range: ageRange(override.set.minAgeMonths, override.set.maxAgeMonths, t) })}</p>
              <Field label={t('members.overrideWhy')}>{(p) => <Input {...p} name="why" required minLength={3} maxLength={200} />}</Field>
              <Button type="submit" size="sm" className="justify-self-start">{t('members.registerAnyway')}</Button>
            </form>
          ) : null}
          {!offers.data ? <Skeleton className="h-32" /> : !offers.data.length ? <p className="text-small text-muted">{t('members.nothingOpen')}</p> : offers.data.map((c) => (
            <div key={c.id} className="grid gap-2">
              <p className="text-small font-semibold">{c.name}{!c.registrationOpen ? <span className="ml-2 text-caption text-warn">{earlyOnly(c) ? t('members.opensOn', { date: date(c.registrationOpensAt!.slice(0, 10)) }) : t('members.notOpenYet')}</span> : null}</p>
              {[...c.sets].sort((a, b) => Number(b.ageFits) - Number(a.ageFits)).map((s) => (
                <button key={s.id} type="button" disabled={!c.registrationOpen && !earlyOnly(c)} onClick={() => (c.registrationOpen ? void register(s) : setEarly({ set: s, opensAt: c.registrationOpensAt! }))} className={`grid gap-0.5 rounded-xl border p-3 text-left text-small transition-colors disabled:opacity-50 ${s.ageFits ? 'border-brand/50 hover:bg-brand/5' : 'border-line opacity-70 hover:bg-surface'}`}>
                  <span className="flex flex-wrap items-center justify-between gap-2"><span className="font-semibold">{s.name}</span><span className="tabular-nums">{money(h.memberUntil && s.memberPriceCents != null ? s.memberPriceCents : s.priceCents, lng)}</span></span>
                  <span className="text-caption text-muted">{s.daysOfWeek.map(dow).join(' ')} {hhmm(s.startMinute)}–{hhmm(s.endMinute)} · {date(s.startsOn)} – {date(s.endsOn)} · {s.facility} · {ageRange(s.minAgeMonths, s.maxAgeMonths, t)}</span>
                  <span className="text-caption">{s.ageFits === false ? <span className="text-warn">{t('members.ageNoFit')}</span> : null} {s.spotsLeft ? t('members.spots', { count: s.spotsLeft }) : <span className="text-warn">{t('members.fullWaitlist')}</span>}{s.held ? <span className="block text-muted">{t('members.spotsHeld', { count: s.held })}</span> : null}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </Dialog>

      <Dialog open={!!passing} onClose={() => setPassing(null)} title={t('members.passTitle', { name: passing?.swimmerName ?? '' })} description={passing?.set.name} closeLabel={t('common.close')}>
        {passing ? <PassLine key={passing.id} id={passing.id} name={passing.swimmerName} onDone={fam.reload} onClose={() => setPassing(null)} /> : null}
      </Dialog>

      <Dialog open={!!early} onClose={() => setEarly(null)} title={t('members.earlyTitle')} description={early ? t('members.earlyHelp', { date: date(early.opensAt.slice(0, 10)), set: early.set.name }) : undefined} closeLabel={t('common.cancel')}>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => early && void register(early.set, undefined, true)}>{t('members.registerEarly')}</Button>
          <Button variant="secondary" onClick={() => setEarly(null)}>{t('common.cancel')}</Button>
        </div>
      </Dialog>

      <Dialog open={editingFamily} onClose={() => setEditingFamily(false)} title={t('members.editFamily')} closeLabel={t('common.cancel')}>
        <form className="grid gap-4" onSubmit={(e) => void saveFamily(e)}>
          <Field label={t('members.familyName')}>{(p) => <Input {...p} name="name" required minLength={2} maxLength={80} defaultValue={h.name} />}</Field>
          <Field label={t('members.address')} hint={t('common.optional')}>{(p) => <Input {...p} name="address" maxLength={200} defaultValue={h.address ?? ''} />}</Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('members.emergencyName')}>{(p) => <Input {...p} name="emName" maxLength={80} defaultValue={h.emergencyName ?? ''} />}</Field>
            <Field label={t('members.emergencyPhone')}>{(p) => <Input {...p} name="emPhone" type="tel" maxLength={30} defaultValue={h.emergencyPhone ?? ''} />}</Field>
          </div>
          <Button type="submit" loading={busy === 'family'} className="justify-self-start">{t('common.save')}</Button>
        </form>
      </Dialog>

      <Dialog open={!!memberForm} onClose={() => setMemberForm(null)} title={memberForm && 'id' in memberForm ? t('members.editMember', { name: memberForm.firstName }) : t('members.addMember')} description={memberForm && 'id' in memberForm ? t('members.editMemberHelp') : undefined} closeLabel={t('common.cancel')}>
        {memberForm ? (
          <MemberForm key={'id' in memberForm ? memberForm.id : 'new'} m={'id' in memberForm ? memberForm : undefined} role={memberForm.role} lastName={h.name} busy={busy === 'member'} onSubmit={(e) => void saveMember(e)} />
        ) : null}
      </Dialog>

      <Dialog open={!!paying} onClose={() => setPaying(null)} title={t('members.takePaymentTitle', { name: paying?.swimmerName ?? '' })} description={paying ? `${paying.set.name} · ${money(paying.priceCents, lng)}` : undefined} closeLabel={t('common.cancel')}>
        <form className="grid gap-4" onSubmit={(e) => void takePayment(e)}>
          <Field label={t('members.payment')}>{(p) => <Select {...p} name="pay" defaultValue="DEBIT">{paymentMethodsFor(can('fees.manage')).map((m) => <option key={m} value={m}>{t(`members.pay.${m}`)}</option>)}</Select>}</Field>
          <Button type="submit" loading={busy === 'pay'} icon={<CreditCard className="h-4 w-4" aria-hidden="true" />} className="justify-self-start">{t('members.charge')}</Button>
        </form>
      </Dialog>

      <Dialog open={selling} onClose={() => setSelling(false)} title={t('members.sell')} description={t('members.sellHelp')} closeLabel={t('common.cancel')}>
        {!fees.data ? <Skeleton className="h-24" /> : !fees.data.filter((x) => x.active).length ? <p className="text-small text-muted">{t('members.noPrices')}</p> : (
          <form className="grid gap-4" onSubmit={(e) => void sell(e)}>
            <Field label={t('members.what')}>{(p) => <Select {...p} name="fee">{(['MEMBERSHIP', 'PASS', 'DROP_IN', 'PROGRAM'] as const).map((k) => <optgroup key={k} label={t(`fees.kind.${k}`)}>{fees.data!.filter((x) => x.kind === k && x.active).map((x) => <option key={x.id} value={x.id}>{x.name} · {money(x.priceCents, lng)}</option>)}</optgroup>)}</Select>}</Field>
            <Field label={t('members.forWhom')} hint={t('common.optional')}>{(p) => <Select {...p} name="member" defaultValue=""><option value="">{t('members.wholeFamily')}</option>{h.members.map((m) => <option key={m.id} value={m.id}>{m.firstName} {m.lastName}</option>)}</Select>}</Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('members.starts')}>{(p) => <Input {...p} name="starts" type="date" defaultValue={new Date().toISOString().slice(0, 10)} />}</Field>
              <Field label={t('members.payment')}>{(p) => <Select {...p} name="pay">{paymentMethodsFor(can('fees.manage')).map((m) => <option key={m} value={m}>{t(`members.pay.${m}`)}</option>)}</Select>}</Field>
            </div>
            <Button type="submit" loading={busy === 'sell'} icon={<CreditCard className="h-4 w-4" aria-hidden="true" />} className="justify-self-start">{t('members.charge')}</Button>
          </form>
        )}
      </Dialog>
      {guardians.length === 0 ? <p className="text-caption text-warn"><Users className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />{t('members.noGuardian')}</p> : null}
    </div>
  );
}

/** One family member's details, for adding someone or correcting them (a new allergy, a new phone number). */
function MemberForm({ m, role: initial, lastName, busy, onSubmit }: { m?: Member; role: Member['role']; lastName: string; busy: boolean; onSubmit: (e: FormEvent<HTMLFormElement>) => void }) {
  const { t } = useTranslation();
  const [role, setRole] = useState<Member['role']>(m?.role ?? initial);
  return (
    <form className="grid gap-4" onSubmit={onSubmit}>
      <Field label={t('members.roleLabel')}>{(p) => <Select {...p} name="role" value={role} onChange={(e) => setRole(e.target.value as Member['role'])}>{(['GUARDIAN', 'CHILD', 'ADULT'] as const).map((r) => <option key={r} value={r}>{t(`members.role.${r}`)}</option>)}</Select>}</Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('members.first')}>{(p) => <Input {...p} name="first" required maxLength={60} defaultValue={m?.firstName} />}</Field>
        <Field label={t('members.last')}>{(p) => <Input {...p} name="last" required maxLength={60} defaultValue={m?.lastName ?? lastName} />}</Field>
        <Field label={t('members.dob')} hint={role === 'CHILD' ? undefined : t('common.optional')}>{(p) => <Input {...p} name="dob" type="date" required={role === 'CHILD'} defaultValue={m?.dateOfBirth ?? ''} />}</Field>
        <Field label={t('members.phone')} hint={t('common.optional')}>{(p) => <Input {...p} name="phone" type="tel" maxLength={30} defaultValue={m?.phone ?? ''} />}</Field>
        <Field label={t('members.email')} hint={t('common.optional')}>{(p) => <Input {...p} name="email" type="email" maxLength={160} defaultValue={m?.email ?? ''} />}</Field>
        <Field label={t('members.safetyNote')} hint={t('members.safetyHint')}>{(p) => <Input {...p} name="note" maxLength={200} defaultValue={m?.safetyNote ?? ''} />}</Field>
      </div>
      <label className="flex items-start gap-2 text-small">
        <input type="checkbox" name="photoConsent" defaultChecked={m?.photoConsent ?? false} className="mt-0.5 h-5 w-5 accent-[rgb(var(--brand))]" />
        <span className="font-semibold">{t('members.photoConsent')}</span>
      </label>
      <Button type="submit" loading={busy} className="justify-self-start">{m ? t('common.save') : t('members.addMember')}</Button>
    </form>
  );
}
