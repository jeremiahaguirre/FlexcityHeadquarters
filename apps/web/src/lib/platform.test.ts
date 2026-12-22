import { afterEach, describe, expect, it, vi } from 'vitest';
import { noteInput, resetActivity } from './activity';
import { CONSOLE_OUT_EVENT, papi, pdownload, platformHeaders } from './platform';
import { liveTrustRequest } from './trust';

afterEach(() => vi.unstubAllGlobals());

describe('Dev console requests', () => {
  it('send the console header, and echo the fh_csrf token when the browser has it', () => {
    vi.stubGlobal('document', { cookie: 'fc_locale=en-CA; fh_csrf=tok%2Den' });
    expect(platformHeaders()).toEqual({ 'x-fh-platform': '1', 'x-fh-csrf': 'tok-en' });
    vi.stubGlobal('document', { cookie: '' });
    expect(platformHeaders()).toEqual({ 'x-fh-platform': '1' });
  });

  it('downloads only from this site’s console API, whatever the path holds', async () => {
    vi.stubGlobal('window', { location: { origin: 'https://app.example.test' } });
    vi.stubGlobal('document', { cookie: '' });
    const fetch = vi.fn(async () => ({ ok: false, status: 404, statusText: 'Not found', json: async () => ({ code: 'NOT_FOUND' }) }));
    vi.stubGlobal('fetch', fetch);
    for (const bad of ['/../users/me', '/..%2F..%2Fx', '\\\\evil.example/x', '@evil.example/x']) {
      await expect(pdownload(bad, 'x.csv'), bad).rejects.toMatchObject({ status: expect.any(Number) });
    }
    const called = fetch.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(called.every((u) => u.startsWith('/api/platform/'))).toBe(true);
    await expect(pdownload('/books/journal.csv?from=2026-01-01&to=2026-01-31', 'j.csv')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(String((fetch.mock.calls.at(-1) as unknown[])[0])).toBe('/api/platform/books/journal.csv?from=2026-01-01&to=2026-01-31');
  });

  it('a refused request says why the sign-in ended by itself; any other refusal says nothing', async () => {
    const heard: unknown[] = [];
    vi.stubGlobal('document', { cookie: '' });
    vi.stubGlobal('window', { dispatchEvent: (e: CustomEvent) => heard.push([e.type, e.detail]) });
    const answer = (status: number, code: string) => vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ code }), { status }));
    for (const [status, code] of [[401, 'SESSION_IDLE'], [401, 'SESSION_EXPIRED'], [401, 'SESSION_REPLACED'], [401, 'UNAUTHENTICATED'], [403, 'SESSION_IDLE']] as const) {
      answer(status, code);
      await expect(papi('/me')).rejects.toMatchObject({ code });
    }
    expect(heard).toEqual([[CONSOLE_OUT_EVENT, 'idle'], [CONSOLE_OUT_EVENT, 'limit'], [CONSOLE_OUT_EVENT, 'replaced']]);
  });

  it('a Trust page refreshing by itself says how long nobody has touched it', async () => {
    vi.stubGlobal('document', { cookie: '' });
    const fetch = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    vi.useFakeTimers();
    try {
      resetActivity();
      noteInput();
      vi.advanceTimersByTime(16 * 60_000);
      await liveTrustRequest('/trust/overview', '"x"');
      expect(fetch.mock.calls[0]![1].headers).toMatchObject({ 'x-fh-idle': '960', 'if-none-match': '"x"' });
    } finally {
      vi.useRealTimers();
      resetActivity();
    }
  });
});
