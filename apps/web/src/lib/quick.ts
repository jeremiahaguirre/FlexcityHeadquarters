'use client';

import { syncPunches, waitingCount } from './offlinePunches';
import { startAuthentication } from '@simplewebauthn/browser';
import { ApiError, api, tenantHeader } from './api';
import { CLIENT_HEADERS } from './appUpdate';
import { DEMO } from './demo';
import type { LoneSession } from './loneWork';

/**
 * Quick punch (apps/api/src/routes/quick.ts): on a device the person has signed in on before, a
 * passkey or the kiosk PIN opens punches and working-alone check-ins without a full sign-in. Its
 * 5-minute token is kept apart from the app's session (lib/api.ts) and is never stored.
 */
export interface QuickPerson { firstName: string; pin: boolean; passkey: boolean }
export interface QuickState {
  userId: string;
  firstName: string;
  /** Punching is on for this person. */
  punches: boolean;
  open: { id: string; localClockIn: string; facility: string } | null;
  shift: { id: string; facilityId: string; facility: string; localStartsAt: string } | null;
  facilities: Array<{ id: string; name: string }>;
  positions: Array<{ id: string; name: string; nameFr: string | null }>;
  loneWork: LoneSession | null;
}

export async function quickApi<T>(path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? 'GET',
    credentials: 'include',
    headers: {
      ...CLIENT_HEADERS,
      ...tenantHeader(),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (!res.ok) {
    const e = (await res.json().catch(() => ({}))) as { code?: string; message?: string; details?: unknown };
    throw new ApiError(res.status, e.code ?? 'ERROR', e.message ?? res.statusText, e.details);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** Who this device is remembered for, if anyone. Never an error: the sign-in form is always there. */
export const quickPerson = (): Promise<QuickPerson | null> => (DEMO ? Promise.resolve(null) : quickApi<QuickPerson | null>('/api/quick').catch(() => null));

/** After a full sign-in: this device may offer quick punch once the session ends. */
export const rememberDevice = (): Promise<void> => (DEMO ? Promise.resolve() : api<void>('/api/quick/device', { method: 'POST' }).catch(() => undefined));
export const forgetDevice = (): Promise<void> => (DEMO ? Promise.resolve() : quickApi<void>('/api/quick/device', { method: 'DELETE' }).catch(() => undefined));

type Unlocked = { accessToken: string };
export const unlockWithPin = async (pin: string) => (await quickApi<Unlocked>('/api/quick/unlock', { method: 'POST', body: { pin } })).accessToken;
export async function unlockWithPasskey() {
  const o = await quickApi<{ challengeId: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }>('/api/quick/passkey/options', { method: 'POST', body: {} });
  const response = await startAuthentication({ optionsJSON: o.options });
  return (await quickApi<Unlocked>('/api/quick/unlock', { method: 'POST', body: { challengeId: o.challengeId, response } })).accessToken;
}
export const quickState = (token: string) => quickApi<QuickState>('/api/quick/state', { token });

/**
 * What the panel opens with. Punches kept on this phone go first, in order; while any still waits,
 * the API's picture of the clock is behind and a new punch would close or open the wrong one, so
 * none is offered (`waiting`).
 */
export async function openQuick(token: string): Promise<{ state: QuickState; sent: number; waiting: number; rejected: number; consent: boolean }> {
  const state = await quickState(token);
  // A new agreement to sign holds them up: signed after a full sign-in, not here.
  let consent = false;
  const send = (path: string, body: unknown) =>
    quickApi(path, { method: 'POST', body, token }).catch((e: unknown) => {
      consent ||= e instanceof ApiError && e.code === 'CONSENT_REQUIRED';
      throw e;
    });
  const { sent, rejected } = await syncPunches(state.userId, { force: true, send });
  return { state: sent ? await quickState(token) : state, sent, waiting: waitingCount(state.userId), rejected, consent };
}

/** The phone itself has no answer from the API (no signal, or the API is down): a punch is kept to send later. */
export const unreachable = (e: unknown) => !(e instanceof ApiError) || e.status >= 500 || e.code === 'CLIENT_OUTDATED';
