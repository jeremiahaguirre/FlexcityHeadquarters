'use client';

import { Clock, LifeBuoy, ShieldCheck } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PasskeyIcon } from '@/components/auth/PasskeyIcon';
import { Button } from '@/components/ui/Button';
import { Field, Input, Select } from '@/components/ui/Field';
import { ApiError, errorText } from '@/lib/apiError';
import { formatTime } from '@/lib/format';
import { currentPosition } from '@/lib/loneWork';
import { enqueuePunch, newPunchId } from '@/lib/offlinePunches';
import { cancelled, passkeysSupported } from '@/lib/passkeys';
import { locate } from '@/lib/punch';
import { type QuickPerson, type QuickState, forgetDevice, openQuick, quickApi, quickPerson, quickState, unlockWithPasskey, unlockWithPin, unreachable } from '@/lib/quick';

/** The unlocked panel closes by itself just before its 5-minute token ends. */
const OPEN_MS = 4.5 * 60_000;

/**
 * On the sign-in page of a device the person has signed in on before: clock in or out and answer a
 * working-alone check with a passkey or the kiosk PIN. Everything else needs the form below it.
 */
export function QuickPunch() {
  const { t, i18n } = useTranslation();
  const [who, setWho] = useState<QuickPerson | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [state, setState] = useState<QuickState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [facilityId, setFacilityId] = useState('');
  const [positionId, setPositionId] = useState('');
  const [askHelp, setAskHelp] = useState(false);
  const [waiting, setWaiting] = useState(0);
  useEffect(() => void quickPerson().then(setWho), []);

  const lock = useCallback(() => {
    setToken(null);
    setState(null);
    setAskHelp(false);
  }, []);
  useEffect(() => {
    if (!token) return;
    const id = setTimeout(lock, OPEN_MS);
    return () => clearTimeout(id);
  }, [token, lock]);

  const failed = (e: unknown) => {
    if (cancelled(e)) return;
    if (e instanceof ApiError && e.status === 401) {
      lock();
      // Forgotten after wrong PINs, or signed out everywhere: only the full sign-in is left.
      if (e.code === 'QUICK_FORGOTTEN' || e.code === 'QUICK_UNKNOWN') setWho(null);
    }
    setError(errorText(t, e));
  };
  async function run(what: string, fn: () => Promise<void>) {
    setBusy(what);
    setError(null);
    setSaid(null);
    try {
      await fn();
    } catch (e) {
      failed(e);
    } finally {
      setBusy(null);
    }
  }

  async function show(tok: string) {
    const { state: next, sent, waiting: left, rejected, consent } = await openQuick(tok);
    if (sent) setSaid(t('timeclock.offline.sentToast', { count: sent }));
    if (rejected) setError(t('quick.refused', { count: rejected }));
    else if (consent) setError(t('errors.CONSENT_REQUIRED'));
    setWaiting(left);
    setState(next);
    setFacilityId(next.facilities.length === 1 ? next.facilities[0]!.id : '');
    setPositionId(next.positions.length === 1 ? next.positions[0]!.id : '');
    setToken(tok);
  }
  const withPin = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const pin = String(new FormData(form).get('pin'));
    form.reset();
    void run('pin', async () => show(await unlockWithPin(pin)));
  };

  async function punch(kind: 'in' | 'out', tok: string, s: QuickState) {
    const tap = { clientId: newPunchId(), kind, occurredAt: new Date().toISOString() };
    const place = s.shift ? { facilityId: s.shift.facilityId, shiftId: s.shift.id } : { facilityId, positionId };
    const body = kind === 'in' ? { ...place, location: await locate() } : undefined;
    try {
      const r = await quickApi<{ locationStatus: string }>(`/api/timeclock/${kind}`, { method: 'POST', token: tok, body: { ...body, clientId: tap.clientId, occurredAt: tap.occurredAt, sentAt: new Date().toISOString() } });
      setSaid(kind === 'in' ? t(`timeclock.location.${r.locationStatus}`) : t('timeclock.clockedOut'));
    } catch (e) {
      // A token that ran out while the phone slept keeps the tap too.
      if (!unreachable(e) && !(e instanceof ApiError && e.status === 401)) throw e;
      // The same tap, sent again at the next unlock or sign-in: the API recognizes its id.
      enqueuePunch(s.userId, { ...tap, ...(body ? { body, place: s.shift?.facility ?? s.facilities.find((f) => f.id === facilityId)?.name } : {}) });
      setSaid(t(kind === 'in' ? 'timeclock.offline.savedIn' : 'timeclock.offline.savedOut'));
      return lock();
    }
    // Recorded; without its new state the panel closes rather than offer the old button again.
    await quickState(tok).then(setState, lock);
  }
  async function alone(action: 'check-in' | 'help', tok: string, s: QuickState) {
    await quickApi(`/api/me/lone-work/${action}`, { method: 'POST', token: tok, body: (s.loneWork?.shareLocation && (await currentPosition())) || {} });
    setAskHelp(false);
    setSaid(t(action === 'help' ? 'loneWork.helpSent' : 'loneWork.checkedIn'));
    setState(await quickState(tok));
  }

  const notice = (
    <div aria-live="polite" className="grid gap-2 empty:hidden">
      {error ? <p className="rounded-xl bg-warn-bg px-4 py-3 text-small text-warn">{error}</p> : null}
      {said ? <p className="rounded-xl bg-ok-bg px-4 py-3 text-small text-ok">{said}</p> : null}
    </div>
  );
  if (!who) return error ? <div className="mt-6">{notice}</div> : null;
  const canPasskey = who.passkey && passkeysSupported();
  if (!canPasskey && !who.pin) return null;
  const lone = state?.loneWork;
  const positionName = (p: { name: string; nameFr: string | null }) => (i18n.language.startsWith('fr') && p.nameFr ? p.nameFr : p.name);

  return (
    <section aria-labelledby="quick-title" className="mt-6 grid gap-4 rounded-2xl border border-line bg-panel p-4">
      <div>
        <h2 id="quick-title" className="flex items-center gap-2 text-body-strong">
          <Clock className="h-5 w-5" aria-hidden="true" />
          {t('quick.title', { name: who.firstName })}
        </h2>
        <p className="mt-1 text-small text-muted">{t('quick.help')}</p>
      </div>
      {notice}
      {token && state ? (
        <>
          {!state.punches ? null : waiting ? (
            <>
              <p className="text-body">{t('quick.waiting', { count: waiting })}</p>
              <Button size="lg" block loading={busy === 'send'} disabled={!!busy} onClick={() => void run('send', () => show(token))}>{t('quick.sendNow')}</Button>
            </>
          ) : state.open ? (
            <>
              <p className="text-body">{t('quick.since', { time: formatTime(state.open.localClockIn, i18n.language), place: state.open.facility })}</p>
              <Button size="lg" block loading={busy === 'out'} disabled={!!busy} onClick={() => void run('out', () => punch('out', token, state))}>{t('quick.clockOut')}</Button>
            </>
          ) : (
            <>
              {state.shift ? null : (
                <>
                  <Field label={t('timeclock.facility')}>{(p) => (
                    <Select {...p} value={facilityId} onChange={(e) => setFacilityId(e.target.value)}>
                      <option value="" />
                      {state.facilities.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </Select>
                  )}</Field>
                  <Field label={t('timeclock.position')}>{(p) => (
                    <Select {...p} value={positionId} onChange={(e) => setPositionId(e.target.value)}>
                      <option value="" />
                      {state.positions.map((x) => <option key={x.id} value={x.id}>{positionName(x)}</option>)}
                    </Select>
                  )}</Field>
                </>
              )}
              <Button size="lg" block className="h-auto min-h-13 whitespace-normal py-2" loading={busy === 'in'} disabled={!!busy || (!state.shift && (!facilityId || !positionId))} onClick={() => void run('in', () => punch('in', token, state))}>
                {state.shift ? t('timeclock.clockInFor', { time: formatTime(state.shift.localStartsAt, i18n.language), place: state.shift.facility }) : t('timeclock.clockIn')}
              </Button>
              <p className="text-caption text-muted">{t('timeclock.locationNote')}</p>
            </>
          )}
          {lone ? (
            <div className="grid gap-3 border-t border-line pt-4">
              <p className="text-body-strong">{t('loneWork.title')} · {lone.location}</p>
              {lone.status === 'HELP' ? <p className="text-small">{t('loneWork.helpWait')}</p> : null}
              <Button size="lg" block variant={state.punches ? 'secondary' : 'primary'} icon={<ShieldCheck className="h-5 w-5" aria-hidden="true" />} loading={busy === 'ok'} disabled={!!busy} onClick={() => void run('ok', () => alone('check-in', token, state))}>{t('loneWork.ok')}</Button>
              {lone.status === 'HELP' ? null : (
                <Button size="lg" block variant="danger" icon={<LifeBuoy className="h-5 w-5" aria-hidden="true" />} loading={busy === 'help'} disabled={!!busy} onClick={() => (askHelp ? void run('help', () => alone('help', token, state)) : setAskHelp(true))}>
                  {t(askHelp ? 'loneWork.helpSend' : 'loneWork.help')}
                </Button>
              )}
              <p className="text-small text-muted">{t('loneWork.emergency')}</p>
            </div>
          ) : null}
          {!state.punches && !lone ? <p className="text-small text-muted">{t('quick.nothing')}</p> : null}
          <Button variant="ghost" block disabled={!!busy} onClick={lock}>{t('quick.done')}</Button>
        </>
      ) : (
        <>
          {canPasskey ? <Button size="lg" block icon={<PasskeyIcon />} loading={busy === 'passkey'} disabled={!!busy} onClick={() => void run('passkey', async () => show(await unlockWithPasskey()))}>{t('quick.passkey')}</Button> : null}
          {who.pin ? (
            <form onSubmit={withPin} className="flex items-end gap-2" noValidate>
              <div className="min-w-0 flex-1">
                <Field label={t('quick.pin')}>{(p) => <Input {...p} name="pin" type="password" inputMode="numeric" autoComplete="off" pattern="\d{4,6}" maxLength={6} required />}</Field>
              </div>
              <Button type="submit" variant="secondary" loading={busy === 'pin'} disabled={!!busy}>{t('quick.open')}</Button>
            </form>
          ) : null}
          <button type="button" className="min-h-11 justify-self-center rounded-lg text-small font-semibold text-muted hover:text-ink hover:underline" onClick={() => void forgetDevice().then(() => setWho(null))}>{t('quick.notYou', { name: who.firstName })}</button>
        </>
      )}
    </section>
  );
}
