'use client';

import { idleHeader } from './activity';
import { ApiError } from './apiError';
import { DEMO } from './demo';
import { demoApi } from './demoApi';
import { fetchRead } from './retry';
import { coalescer } from './coalesce';
import { CLIENT_HEADERS, checkForUpdate, markOutdated, noteServerVersion } from './appUpdate';

export { ApiError };

/**
 * Browser API client.
 * - The access token lives only in memory (never localStorage), so XSS can't
 *   lift a long-lived credential. The refresh token is an HTTP-only cookie.
 * - On 401, it refreshes once and retries.
 */
/**
 * An FH support visit: this tab only remembers *that* it is one (no secret). The token itself is
 * in memory, and after a reload comes back from an HttpOnly cookie (POST /api/auth/support/resume).
 */
export const SUPPORT_MODE_KEY = 'fh-support-mode';
export function isSupportVisit(): boolean {
  try {
    return typeof window !== 'undefined' && sessionStorage.getItem(SUPPORT_MODE_KEY) === '1';
  } catch {
    return false;
  }
}
let accessToken: string | null = null;
let refreshing: ReturnType<typeof refresh> | null = null;

/** False once the sign-in is known to be over; a renewal that merely got no answer keeps the token. */
export const holdsSignIn = () => accessToken !== null;

export function tenantHeader(): Record<string, string> {
  // In development the API trusts this header; production resolves the tenant from Host.
  const host = window.location.hostname;
  const sub = host.split('.')[0];
  return host.includes('.') && sub ? { 'x-tenant-subdomain': sub } : {};
}

/** This sign-in is over (`detail`: 'idle', 'limit' or 'replaced' when it ended by itself). lib/session.tsx goes to the sign-in page. */
export const SIGNED_OUT_EVENT = 'fh:signed-out';
export const OVER: Record<string, 'idle' | 'limit' | 'replaced'> = { SESSION_IDLE: 'idle', SESSION_EXPIRED: 'limit', SESSION_REPLACED: 'replaced' };
function signedOut(code: string | undefined) {
  accessToken = null;
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SIGNED_OUT_EVENT, { detail: OVER[code ?? ''] ?? null }));
}

/** 'refused': the sign-in is over, and asking again can't bring it back (the reason has been announced). */
async function refresh(): Promise<'ok' | 'refused' | 'failed'> {
  // A support visit isn't renewed (when it ends, it ends): a reload only gets its token back.
  const support = isSupportVisit();
  refreshing ??= fetch(support ? '/api/auth/support/resume' : '/api/auth/refresh', { method: 'POST', credentials: 'include', headers: { ...CLIENT_HEADERS, ...tenantHeader(), ...(support ? { 'x-fh-support': '1' } : {}) } })
    .then(async (r) => {
      if (!r.ok) {
        if (r.status !== 401) return 'failed';
        if (!support) signedOut(((await r.json().catch(() => ({}))) as { code?: string }).code);
        return 'refused';
      }
      accessToken = ((await r.json()) as { accessToken: string }).accessToken;
      return 'ok' as const;
    })
    .catch(() => 'failed' as const)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}, retry = true, steppedUp = false): Promise<T> {
  if (DEMO) return demoApi<T>(path, init);
  const refused = !accessToken && retry && !path.startsWith('/api/auth/') && (await refresh()) === 'refused';
  const method = init.method ?? 'GET';
  const send = () =>
    fetch(path, {
      method,
      credentials: 'include',
      headers: {
        ...CLIENT_HEADERS,
        ...idleHeader(),
        ...tenantHeader(),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  // Reads ride out a brief overload, deployment or failover (lib/retry.ts); changes never repeat.
  const res = method === 'GET' ? await fetchRead(send) : await send();
  // A different build answering: maybe a newer web build is out (lib/appUpdate.ts).
  noteServerVersion(res.headers.get('x-fh-version'));
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string; details?: unknown };
    // Sensitive action, sign-in not recent: confirm with a passkey or password, then try once more.
    if (body.code === 'STEP_UP_REQUIRED' && !steppedUp && stepUpHandler && (await stepUpHandler())) return api<T>(path, init, retry, true);
    // The organization needs a passkey for this account: give it (or set one up), then try once more.
    if (body.code === 'MFA_REQUIRED' && !steppedUp && (await secondFactor(body.details))) return api<T>(path, init, retry, true);
    // Past its time limits: refreshing can't bring it back.
    if (res.status === 401 && OVER[body.code ?? '']) signedOut(body.code);
    else if (res.status === 401 && body.code !== 'STEP_UP_REQUIRED' && retry && !refused && !path.startsWith('/api/auth/')) {
      if ((await refresh()) === 'ok') return api<T>(path, init, false, steppedUp);
    }
    // A new version of the agreement to sign: the app reloads the session and shows it.
    if (body.code === 'CONSENT_REQUIRED' && typeof window !== 'undefined') window.dispatchEvent(new Event(CONSENT_EVENT));
    // This build is older than the API supports: refresh once nothing is in progress (offline punches stay queued).
    if (body.code === 'CLIENT_OUTDATED') markOutdated();
    throw new ApiError(res.status, body.code ?? 'ERROR', body.message ?? res.statusText, body.details);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}
export const CONSENT_EVENT = 'fh:consent-required';

type StepUpHandler = () => Promise<boolean>;
let stepUpHandler: StepUpHandler | null = null;
/** The app registers the "Confirm it's you" dialog here. */
export function setStepUpHandler(fn: StepUpHandler | null) {
  stepUpHandler = fn;
}
/** `most`: signed in on that many devices already; confirming signs the oldest one out. */
type MfaHandler = (most?: number) => Promise<boolean>;
let mfaHandler: MfaHandler | null = null;
let mfaPending: Promise<boolean> | null = null;
/** The app registers the "Confirm with your passkey" dialog here. */
export function setMfaHandler(fn: MfaHandler | null) {
  mfaHandler = fn;
}
/** Several screens can hit the requirement at once: they all wait on one prompt. */
function secondFactor(details?: unknown): Promise<boolean> {
  if (!mfaHandler) return Promise.resolve(false);
  mfaPending ??= mfaHandler((details as { sessions?: number } | undefined)?.sessions).finally(() => {
    mfaPending = null;
  });
  return mfaPending;
}
/** After signing in with a passkey or confirming it's you. */
export function setAccessToken(token: string) {
  accessToken = token;
}

/**
 * Fetches a file (e.g. a CSV export). Resolves with the blob and response
 * headers; a JSON error body is returned as `error` instead of thrown so the
 * screen can show its details (like payroll problems).
 */
export async function apiDownload(path: string, retry = true, body?: unknown): Promise<{ ok: true; blob: Blob; headers: Headers } | { ok: false; status: number; error: Record<string, unknown> }> {
  if (DEMO) return demoApi(path, { method: 'DOWNLOAD' });
  const refused = !accessToken && retry && (await refresh()) === 'refused';
  const res = await fetch(path, {
    credentials: 'include',
    ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    headers: { ...CLIENT_HEADERS, ...idleHeader(), ...tenantHeader(), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
  });
  if (!res.ok) {
    const error = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (error.code === 'STEP_UP_REQUIRED' && retry && stepUpHandler && (await stepUpHandler())) return apiDownload(path, false, body);
    if (error.code === 'MFA_REQUIRED' && retry && (await secondFactor(error.details))) return apiDownload(path, false, body);
    if (res.status === 401 && OVER[String(error.code)]) signedOut(String(error.code));
    else if (res.status === 401 && error.code !== 'STEP_UP_REQUIRED' && retry && !refused && (await refresh()) === 'ok') return apiDownload(path, false, body);
    return { ok: false, status: res.status, error };
  }
  return { ok: true, blob: await res.blob(), headers: res.headers };
}

/** Hands a blob to the browser as a download. */
export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function login(email: string, password: string) {
  const r = await api<{ accessToken: string; user: { id: string; firstName: string; roles: string[]; locale: string } }>(
    '/api/auth/login',
    { method: 'POST', body: { email, password } },
    false,
  );
  accessToken = r.accessToken;
  return r.user;
}

export interface SsoInfo { protocol: 'OIDC' | 'SAML'; label: string | null; enforced: boolean }

/** What the sign-in page needs: single sign-on, and whether the organization is closed (export only). */
export async function signInInfo(): Promise<{ sso: SsoInfo | null; closed: { exportUntil: string | null } | null }> {
  if (DEMO) return { sso: null, closed: null };
  const r = await api<{ sso?: SsoInfo | null; closed?: { exportUntil: string | null } }>('/api/public/tenant', {}, false).catch(() => null);
  return { sso: r?.sso ?? null, closed: r?.closed ?? null };
}

/** After single sign-on: trades the one-time code for a session. */
export async function ssoExchange(code: string) {
  const r = await api<{ accessToken: string; user: { id: string; firstName: string; roles: string[]; locale: string } }>('/api/auth/sso/exchange', { method: 'POST', body: { code } }, false);
  accessToken = r.accessToken;
  return r.user;
}

export async function logout() {
  // This device stops getting the person's push notifications (shared tablets and deck phones).
  await import('./device').then((d) => d.forgetPushDevice()).catch(() => undefined);
  // …and stops offering quick punch for them (lib/quick.ts).
  if (!isSupportVisit()) await import('./quick').then((q) => q.forgetDevice()).catch(() => undefined);
  if (isSupportVisit()) await api('/api/auth/support/end', { method: 'POST' }, false).catch(() => undefined);
  await api('/api/auth/logout', { method: 'POST' }, false).catch(() => undefined);
  accessToken = null;
  try {
    sessionStorage.removeItem(SUPPORT_MODE_KEY);
  } catch {
    /* fine */
  }
  await clearCached();
}

/** Shared deck phones: don't leave rosters (children's names) or cached pages behind, however the sign-in ended. */
export async function clearCached() {
  try {
    localStorage.removeItem('fh-lessons-cache');
    if ('caches' in window) for (const k of await caches.keys()) if (k.startsWith('fh-')) await caches.delete(k);
  } catch {
    /* nothing cached */
  }
}

/**
 * Live notification signals over Server-Sent Events, read with fetch() so the
 * Bearer token can be sent. Reconnects with backoff; returns a stop function.
 */
const changeListeners = new Map<string, Set<() => void>>();

/**
 * Subscribe to an organization's shared-state changes (the API's lib/changes.ts topics: 'lonework',
 * 'deck'), carried by the live stream that streamNotifications() keeps open. The callback should
 * refetch. It also runs after the stream reconnects, since changes in between were missed.
 */
export function onLiveChange(topic: string, fn: () => void): () => void {
  let set = changeListeners.get(topic);
  if (!set) changeListeners.set(topic, (set = new Set()));
  set.add(fn);
  return () => void set!.delete(fn);
}

/** Signals for a topic within this window refetch once (lib/coalesce.ts). */
export const CHANGE_COALESCE_MS = 250;
const emitChange = coalescer(CHANGE_COALESCE_MS, (topic) => {
  const sets = topic === '*' ? [...changeListeners.values()] : [changeListeners.get(topic)];
  for (const set of sets) for (const fn of set ?? []) fn();
});

/**
 * The API closed this stream to make room for the same person's newer one (more than 10 tabs or
 * devices on one server, apps/api lib/streamSlots.ts). Reconnecting at once would close the next
 * oldest, which would reconnect in turn, for ever: wait at least this long, and until the tab is
 * visible, so only a tab someone is looking at takes a stream back.
 */
export const EVICTED_WAIT_MS = 5 * 60_000;

/** Resolves once `ms` has passed and the page is visible (or `stop` says to give up). */
function waitVisible(ms: number, stop: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(() => {
      if (stop() || typeof document === 'undefined' || document.visibilityState === 'visible') return resolve();
      const on = () => {
        if (!stop() && document.visibilityState !== 'visible') return;
        document.removeEventListener('visibilitychange', on);
        resolve();
      };
      document.addEventListener('visibilitychange', on);
    }, ms);
  });
}

export function streamNotifications(onSignal: () => void): () => void {
  if (DEMO) return () => undefined;
  let stopped = false;
  let controller: AbortController | null = null;
  let delay = 2000;
  let connected = false;
  let evicted = false;
  const run = async () => {
    while (!stopped) {
      try {
        if (!accessToken) await refresh();
        controller = new AbortController();
        const res = await fetch('/api/notifications/stream', {
          headers: { ...CLIENT_HEADERS, ...idleHeader(), ...tenantHeader(), ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
          signal: controller.signal,
        });
        if (res.status === 401) await refresh();
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        delay = 2000;
        // Signals sent while disconnected were missed: refetch once after every reconnection.
        if (connected) {
          onSignal();
          emitChange('*');
          // A dropped stream is often a deployment: is a newer build out?
          void checkForUpdate();
        }
        connected = true;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const events = buf.split('\n\n');
          buf = events.pop() ?? '';
          if (events.some((e) => e.includes('event: notification'))) onSignal();
          if (events.some((e) => e.includes('event: evicted'))) evicted = true;
          for (const e of events) {
            if (!e.includes('event: change')) continue;
            const data = /^data: (.*)$/m.exec(e)?.[1];
            try {
              const topic = (JSON.parse(data ?? '{}') as { topic?: unknown }).topic;
              if (typeof topic === 'string') emitChange(topic);
            } catch {
              /* ignore a malformed signal */
            }
          }
        }
      } catch {
        /* fall through to retry */
      }
      if (stopped) break;
      if (evicted) {
        evicted = false;
        await waitVisible(EVICTED_WAIT_MS, () => stopped);
        continue;
      }
      // Random jitter: after a deployment every open phone loses its stream at once, and they
      // shouldn't all reconnect in the same second.
      await new Promise((r) => setTimeout(r, delay * (0.5 + Math.random() * 0.5)));
      delay = Math.min(delay * 2, 60_000);
    }
  };
  void run();
  return () => {
    stopped = true;
    controller?.abort();
  };
}
