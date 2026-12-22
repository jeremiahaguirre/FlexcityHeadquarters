'use client';

import { UserCheck } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApprovalDetail } from './ApprovalDetail';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { ErrorNotice } from '@/components/ui/ErrorNotice';
import { Field, Input, Select } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusPill } from '@/components/ui/StatusPill';
import { type ApprovalChange, approvalText } from '@/lib/secondApprovals';
import { api } from '@/lib/api';
import { formatMoment } from '@/lib/format';
import { useAction, useQuery } from '@/lib/useQuery';

type Status = 'PENDING' | 'APPROVED' | 'DECLINED' | 'CANCELLED' | 'EXPIRED';
interface ApprovalRequest { id: string; kind: string; about: string | null; detail?: ApprovalChange[] | null; status: Status; requestedBy: string | null; mine: boolean; canDecide: boolean; nobody: boolean; support?: boolean; decidedBy: string | null; note: string | null; createdAt: string; decidedAt: string | null; expiresAt: string }
interface View { requests: ApprovalRequest[]; secondApprover: { id: string; name: string | null; active: boolean } | null; canName: boolean }
const TONE = { PENDING: 'pending', APPROVED: 'ok', DECLINED: 'warn', CANCELLED: 'inactive', EXPIRED: 'inactive' } as const;

/**
 * Changes waiting for a second person, the latest decisions, and who that person can be.
 * `mine`: on someone's own profile, only when there is something to show. `closed`: a closed
 * organization's export page, the only place its administrators have.
 */
export function SecondApprovalsCard({ heading = true, mine = false, closed = false }: { heading?: boolean; mine?: boolean; closed?: boolean }) {
  const { t, i18n } = useTranslation();
  const data = useQuery<View>('/api/second-approvals');
  const { run, busy } = useAction();
  const [deciding, setDeciding] = useState<{ r: ApprovalRequest; approve: boolean } | null>(null);
  const when = (iso: string) => formatMoment(iso, i18n.language);
  const { requests = [], secondApprover = null, canName = false } = data.data ?? {};
  const what = (r: ApprovalRequest) => approvalText(t, r);

  async function decide(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!deciding) return;
    const { r, approve } = deciding;
    const note = String(new FormData(e.currentTarget).get('note') ?? '').trim() || null;
    const done = await run('decide', () => api(`/api/second-approvals/${r.id}/decision`, { method: 'POST', body: { approve, note } }), t(approve ? 'secondApprovals.approved' : 'secondApprovals.declined'));
    if (done !== undefined) setDeciding(null);
    await data.reload();
  }
  const cancel = async (r: ApprovalRequest) => {
    await run(r.id, () => api(`/api/second-approvals/${r.id}`, { method: 'DELETE' }), t('secondApprovals.cancelled'));
    await data.reload();
  };
  if (mine && !requests.length) return null;
  return (
    <Card>
      {heading ? <CardHeader title={t('secondApprovals.title')} description={t('secondApprovals.help')} /> : null}
      <CardBody className="grid gap-5 pt-3">
        {data.error ? <ErrorNotice onRetry={data.reload} /> : !data.data ? <Skeleton className="h-24" /> : null}
        {data.data && !requests.length ? <p className="text-small text-muted">{t('secondApprovals.none')}</p> : null}
        {requests.length ? (
          <ul className="divide-y divide-line">
            {requests.map((r) => (
              <li key={r.id} className="grid gap-2 py-3 first:pt-0">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <span className="min-w-0 flex-1 basis-56 text-small font-semibold">{what(r)}</span>
                  <StatusPill tone={TONE[r.status]}>{t(`secondApprovals.status.${r.status}`)}</StatusPill>
                </div>
                <p className="text-caption text-muted">
                  {t('secondApprovals.asked', { name: r.requestedBy ?? t('secondApprovals.someone'), date: when(r.createdAt) })}
                  {r.decidedAt && r.status !== 'CANCELLED' ? ` · ${t('secondApprovals.decided', { name: r.decidedBy ?? t('secondApprovals.someone'), date: when(r.decidedAt) })}` : ''}
                  {r.status === 'PENDING' ? ` · ${t('secondApprovals.until', { date: when(r.expiresAt) })}` : ''}
                </p>
                <ApprovalDetail changes={r.detail} />
                {r.note ? <p className="text-caption text-muted">{t('secondApprovals.noteLine', { note: r.note })}</p> : null}
                {r.nobody ? <p className="text-small text-warn">{t(!r.support ? 'secondApprovals.nobody' : closed ? 'secondApprovals.nobodyClosed' : 'secondApprovals.nobodySupport')}</p> : null}
                {r.canDecide || (r.mine && r.status === 'PENDING') ? (
                  <div className="flex flex-wrap gap-2">
                    {r.canDecide ? <Button size="sm" onClick={() => setDeciding({ r, approve: true })}>{t('secondApprovals.approve')}</Button> : null}
                    {r.canDecide ? <Button size="sm" variant="secondary" onClick={() => setDeciding({ r, approve: false })}>{t('secondApprovals.decline')}</Button> : null}
                    {r.mine && r.status === 'PENDING' ? <Button size="sm" variant="ghost" loading={busy === r.id} onClick={() => void cancel(r)}>{t('secondApprovals.cancel')}</Button> : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {canName && !mine ? <NameApprover key={secondApprover?.id ?? 'none'} now={secondApprover} asked={data.reload} /> : null}
      </CardBody>
      {deciding ? (
        <Dialog open title={t(deciding.approve ? 'secondApprovals.approveTitle' : 'secondApprovals.declineTitle')} onClose={() => setDeciding(null)}>
          <form onSubmit={(e) => void decide(e)} className="grid gap-4">
            <p className="text-small font-semibold">{what(deciding.r)}</p>
            <ApprovalDetail changes={deciding.r.detail} />
            <p className="text-small text-muted">{t(deciding.approve ? 'secondApprovals.approveHelp' : 'secondApprovals.declineHelp', { name: deciding.r.requestedBy ?? t('secondApprovals.someone') })}</p>
            <Field label={t('secondApprovals.note')}>{(p) => <Input {...p} name="note" maxLength={300} />}</Field>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={() => setDeciding(null)}>{t('common.cancel')}</Button>
              <Button type="submit" variant={deciding.approve ? 'primary' : 'danger'} loading={busy === 'decide'}>{t(deciding.approve ? 'secondApprovals.approve' : 'secondApprovals.decline')}</Button>
            </div>
          </form>
        </Dialog>
      ) : null}
    </Card>
  );
}

/** The person who can approve besides HR administrators; naming one is itself a change for two people. */
function NameApprover({ now, asked }: { now: View['secondApprover']; asked: () => Promise<void> }) {
  const { t } = useTranslation();
  const people = useQuery<Array<{ id: string; name: string; status: string }>>('/api/users');
  const { run, busy } = useAction();
  const [who, setWho] = useState(now?.id ?? '');
  const active = (people.data ?? []).filter((p) => p.status === 'ACTIVE' || p.id === now?.id);
  async function ask(e: FormEvent) {
    e.preventDefault();
    const r = await run('name', () => api('/api/second-approvals/approver', { method: 'PUT', body: { userId: who || null } }), t('secondApprovals.sent'));
    if (r !== undefined) await asked();
  }
  return (
    <form onSubmit={(e) => void ask(e)} className="grid gap-3 border-t border-line pt-4">
      <Field label={t('secondApprovals.approver')} hint={t('secondApprovals.approverHelp')}>
        {(p) => (
          <Select {...p} value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">{t('secondApprovals.approverNone')}</option>
            {now && !active.some((x) => x.id === now.id) ? <option value={now.id}>{now.name ?? t('secondApprovals.someone')}</option> : null}
            {active.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </Select>
        )}
      </Field>
      {now && !now.active ? <p className="text-small text-warn">{t('secondApprovals.approverGone', { name: now.name ?? '' })}</p> : null}
      <div>
        <Button type="submit" variant="secondary" size="sm" disabled={who === (now?.id ?? '')} loading={busy === 'name'} icon={<UserCheck className="h-4 w-4" aria-hidden="true" />}>{t('secondApprovals.askChange')}</Button>
      </div>
    </form>
  );
}
