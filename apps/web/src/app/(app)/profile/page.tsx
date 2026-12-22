'use client';

import { BadgeCheck, Clock3, FileSignature, Pencil, Plus } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SignaturePad } from '@/components/SignaturePad';
import { MyFile } from '@/components/people/MyFile';
import { MyOnboarding } from '@/components/people/MyOnboarding';
import { RecordText } from '@/components/people/RecordText';
import { MyRestrictions } from '@/components/people/AccommodationPanel';
import { MyReviews } from '@/components/hr/Reviews';
import { MyTraining } from '@/components/hr/Training';
import { Avatar } from '@/components/ui/Avatar';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { Dialog } from '@/components/ui/Dialog';
import { Field, Input, Select } from '@/components/ui/Field';
import { StatusPill } from '@/components/ui/StatusPill';
import { useVocabulary } from '@/lib/useVocabulary';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { LOCALE_COOKIE } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { useAction, useQuery } from '@/lib/useQuery';
import { PasskeysCard } from '@/components/auth/PasskeysCard';
import { SessionsCard } from '@/components/auth/SessionsCard';
import { SecondApprovalsCard } from '@/components/approvals/SecondApprovalsCard';
import { addPasskey } from '@/lib/passkeys';
import { AppearanceCard } from '@/components/shell/AppearanceCard';
import { PushCard } from '@/components/device/PushCard';
import { TextAlertsCard } from '@/components/device/TextAlertsCard';
import { CalendarFeedCard } from '@/components/device/CalendarFeedCard';
import { KioskPinCard } from '@/components/kiosk/KioskCards';
import { DocumentsCard } from '@/components/people/DocumentsCard';
import { EmergencyContactsCard } from '@/components/people/EmergencyContacts';
import { MyPolicies } from '@/components/hr/Policies';
import { ReportingCard } from '@/components/people/Reporting';

type MyCert = NonNullable<ReturnType<typeof useSession>['me']>['certifications'][number];

interface Record { id: string; summary: string; issuedAt: string; acknowledgedAt: string | null; stewardPresent: boolean }

/** The signed-in person's own profile: contact details and language, password and passkeys, certifications, and records waiting for their signature. */
export default function ProfilePage() {
  const { t, i18n } = useTranslation();
  const vocab = useVocabulary();
  const lng = i18n.language;
  const { me, reload } = useSession();
  const { run, busy } = useAction();
  const catalog = useQuery<Array<{ id: string; name: string; nameFr: string | null; issuingBody: string }>>('/api/certifications');
  const records = useQuery<Record[]>('/api/me/discipline');
  // 'new', or one of my own certificates still awaiting verification (those can still be corrected or removed).
  const [adding, setAdding] = useState<MyCert | 'new' | null>(null);
  const [signing, setSigning] = useState<Record | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [pwError, setPwError] = useState<string | null>(null);
  if (!me) return null;
  const name = `${me.firstName} ${me.lastName}`;
  const certName = (c: { name: string; nameFr: string | null }) => (lng === 'fr-CA' && c.nameFr ? c.nameFr : c.name);
  const unsigned = records.data?.filter((r) => !r.acknowledgedAt) ?? [];

  async function saveContact(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const locale = String(f.get('locale')) as 'en-CA' | 'fr-CA';
    const ok = await run('contact', () => api('/api/me', { method: 'PATCH', body: { phone: String(f.get('phone') || '') || null, locale } }), t('profile.saved'));
    if (ok !== undefined && locale !== lng) {
      document.cookie = `${LOCALE_COOKIE}=${locale}; path=/; max-age=31536000; samesite=lax`;
      document.documentElement.lang = locale;
      void i18n.changeLanguage(locale);
    }
    await reload();
  }

  async function changePassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    if (f.get('newPassword') !== f.get('confirm')) return setPwError(t('reset.mismatch'));
    setPwError(null);
    const ok = await run('pw', () => api('/api/me/password', { method: 'POST', body: { currentPassword: f.get('currentPassword'), newPassword: f.get('newPassword') } }), t('profile.passwordChanged'));
    if (ok !== undefined) form.reset();
  }

  async function addCert(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const editing = adding !== 'new' ? adding : null;
    const body = { certificationId: f.get('cert'), issueDate: f.get('issue'), expiryDate: f.get('expiry') || null };
    const ok = await run('cert', () => api(editing ? `/api/me/certifications/${editing.id}` : '/api/me/certifications', { method: editing ? 'PATCH' : 'POST', body }), t(editing ? 'profile.certUpdated' : 'profile.certAdded'));
    if (ok !== undefined) {
      setAdding(null);
      await reload();
    }
  }

  async function removeCert(c: MyCert) {
    const ok = await run('certRemove', () => api(`/api/me/certifications/${c.id}`, { method: 'DELETE' }), t('profile.certRemoved'));
    if (ok !== undefined) {
      setAdding(null);
      await reload();
    }
  }

  async function acknowledge() {
    if (!signing || !signature) return;
    const ok = await run('sign', () => api(`/api/me/discipline/${signing.id}/acknowledge`, { method: 'POST', body: { signature } }), t('profile.signed'));
    if (ok !== undefined) {
      setSigning(null);
      setSignature(null);
      await records.reload();
    }
  }


  return (
    <div className="grid gap-6">
      <header className="flex items-center gap-4">
        <Avatar name={name} size="lg" />
        <div>
          <h1 className="text-title">{name}</h1>
          <p className="text-body text-muted">
            {me.roles.map((r) => vocab.role(r)).join(' · ')} · {me.email}
          </p>
        </div>
      </header>

      {unsigned.length ? (
        <Card className="border-warn/40">
          <CardHeader title={t('profile.toSign')} description={t('profile.toSignHelp')} />
          <CardBody className="grid gap-3 pt-3">
            {unsigned.map((r) => (
              <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-warn-bg px-4 py-3">
                <p className="text-small">{t('profile.recordFrom', { date: formatDate(r.issuedAt.slice(0, 10) + 'T12:00:00', lng, 'dated') })}</p>
                <Button size="sm" icon={<FileSignature className="h-4 w-4" aria-hidden="true" />} onClick={() => setSigning(r)}>
                  {t('profile.readAndSign')}
                </Button>
              </div>
            ))}
          </CardBody>
        </Card>
      ) : null}

      <div className="gap-6 lg:columns-2 *:mb-6 *:break-inside-avoid">
        {me.support ? null : <ReportingCard />}
        <DocumentsCard />
        <AppearanceCard />
        <PushCard />
        <TextAlertsCard />
        <CalendarFeedCard />
        <KioskPinCard />
        <PasskeysCard
          list={() => api('/api/me/passkeys')}
          add={addPasskey}
          remove={(id) => api(`/api/me/passkeys/${id}`, { method: 'DELETE' })}
        />
        {me.support ? null : <SessionsCard />}
        {me.support ? null : <SecondApprovalsCard mine />}
        <Card>
          <CardHeader title={t('profile.certifications')} action={<Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" aria-hidden="true" />} onClick={() => setAdding('new')}>{t('profile.addCert')}</Button>} />
          <CardBody className="pt-3">
            {!me.certifications.length ? (
              <p className="text-small text-muted">{t('profile.noCerts')}</p>
            ) : (
              <ul className="divide-y divide-line">
                {me.certifications.map((c) => {
                  const expired = c.expiryDate && c.expiryDate < new Date().toISOString().slice(0, 10);
                  return (
                    <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                      <div className="min-w-0">
                        <p className="text-small font-semibold">{certName(c.certification)}</p>
                        <p className="text-caption text-muted">{c.expiryDate ? t('profile.expires', { date: formatDate(`${c.expiryDate}T12:00:00`, lng, 'dated') }) : t('profile.noExpiry')}</p>
                      </div>
                      {expired ? (
                        <StatusPill tone="danger">{t('profile.expired')}</StatusPill>
                      ) : c.verified ? (
                        <StatusPill tone="ok" icon={<BadgeCheck className="h-3.5 w-3.5" aria-hidden="true" />}>{t('profile.verified')}</StatusPill>
                      ) : (
                        <span className="flex flex-wrap items-center gap-2">
                          <StatusPill tone="neutral" icon={<Clock3 className="h-3.5 w-3.5" aria-hidden="true" />}>{t('profile.awaiting')}</StatusPill>
                          <Button size="sm" variant="ghost" icon={<Pencil className="h-4 w-4" aria-hidden="true" />} aria-label={t('profile.editCertFor', { name: certName(c.certification) })} onClick={() => setAdding(c)}>
                            {t('common.edit')}
                          </Button>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </CardBody>
        </Card>

        <MyOnboarding />
        <MyRestrictions />
        <MyFile />
        <MyReviews />
        <MyTraining />

        <Card>
          <CardHeader title={t('profile.contact')} />
          <CardBody className="pt-3">
            <form onSubmit={(e) => void saveContact(e)} className="grid gap-4">
              <Field label={t('profile.phone')}>{(p) => <Input {...p} name="phone" type="tel" autoComplete="tel" defaultValue={me.phone ?? ''} />}</Field>
              <Field label={t('profile.language')} hint={t('profile.languageHint')}>
                {(p) => (
                  <Select {...p} name="locale" defaultValue={me.locale}>
                    <option value="en-CA">English</option>
                    <option value="fr-CA">Français</option>
                  </Select>
                )}
              </Field>
              <Button type="submit" className="justify-self-start" loading={busy === 'contact'}>
                {t('common.save')}
              </Button>
            </form>
          </CardBody>
        </Card>

        <EmergencyContactsCard path="/api/me/emergency-contacts" own />
        <MyPolicies />

        <Card>
          <CardHeader title={t('profile.password')} />
          <CardBody className="pt-3">
            <form onSubmit={(e) => void changePassword(e)} className="grid gap-4">
              <Field label={t('profile.currentPassword')}>{(p) => <Input {...p} name="currentPassword" type="password" autoComplete="current-password" required />}</Field>
              <Field label={t('reset.password')} hint={t('reset.rule')}>{(p) => <Input {...p} name="newPassword" type="password" autoComplete="new-password" minLength={12} required />}</Field>
              <Field label={t('reset.confirm')} error={pwError ?? undefined}>{(p) => <Input {...p} name="confirm" type="password" autoComplete="new-password" required />}</Field>
              <Button type="submit" className="justify-self-start" loading={busy === 'pw'}>
                {t('profile.changePassword')}
              </Button>
            </form>
          </CardBody>
        </Card>
      </div>

      <Dialog open={adding !== null} onClose={() => setAdding(null)} title={t(adding && adding !== 'new' ? 'profile.editCert' : 'profile.addCert')} description={t('profile.addCertHelp')} closeLabel={t('common.close')}>
        <form key={adding && adding !== 'new' ? adding.id : 'new'} onSubmit={(e) => void addCert(e)} className="grid gap-4">
          <Field label={t('profile.certification')}>
            {(p) => (
              <Select {...p} name="cert" required defaultValue={adding && adding !== 'new' ? adding.certification.id : ''}>
                <option value="">{t('common.choose')}</option>
                {catalog.data?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {certName(c)} · {c.issuingBody}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('profile.issued')}>{(p) => <Input {...p} name="issue" type="date" required defaultValue={adding && adding !== 'new' ? adding.issueDate : undefined} />}</Field>
            <Field label={t('profile.expiry')} hint={t('profile.expiryHint')}>{(p) => <Input {...p} name="expiry" type="date" defaultValue={adding && adding !== 'new' ? (adding.expiryDate ?? '') : undefined} />}</Field>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            {adding && adding !== 'new' ? (
              <Button variant="ghost" className="mr-auto text-danger" loading={busy === 'certRemove'} onClick={() => void removeCert(adding)}>
                {t('profile.removeCert')}
              </Button>
            ) : null}
            <Button variant="ghost" onClick={() => setAdding(null)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" loading={busy === 'cert'}>
              {t(adding && adding !== 'new' ? 'common.save' : 'profile.addCert')}
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={signing !== null}
        onClose={() => setSigning(null)}
        title={t('profile.recordTitle')}
        description={signing ? t('profile.recordFrom', { date: formatDate(signing.issuedAt.slice(0, 10) + 'T12:00:00', lng, 'dated') }) : ''}
        closeLabel={t('common.close')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSigning(null)}>
              {t('common.cancel')}
            </Button>
            <Button disabled={!signature} loading={busy === 'sign'} onClick={() => void acknowledge()}>
              {t('profile.confirmReceipt')}
            </Button>
          </>
        }
      >
        {signing ? (
          <div className="grid gap-4">
            <RecordText text={signing.summary} className="rounded-xl bg-surface px-4 py-3 text-small" />
            <p className="text-small text-muted">{t('profile.signMeaning')}</p>
            <SignaturePad onChange={setSignature} />
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}
