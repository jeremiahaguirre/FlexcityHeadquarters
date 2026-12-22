import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Opening the app after the sign-in ended by itself: what the API answers, and what the app hears. */
const heard: Array<string | null> = [];
const fetched: string[] = [];
let cookie = true;
vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { hostname: 'x.localhost' } }));
window.addEventListener('fh:signed-out', (e) => void heard.push((e as CustomEvent<string | null>).detail));
const json = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
vi.stubGlobal('fetch', async (path: string) => {
  fetched.push(path);
  if (path !== '/api/auth/refresh') return json(401, { code: 'UNAUTHENTICATED' });
  // The first refusal says why and clears the cookie; without the cookie there is nothing to say.
  const had = cookie;
  cookie = false;
  return json(401, { code: had ? 'SESSION_IDLE' : 'UNAUTHENTICATED' });
});

const { api } = await import('./api');

describe('a sign-in that ended by itself', () => {
  beforeEach(() => {
    heard.length = 0;
    fetched.length = 0;
    cookie = true;
  });

  it('is refused once, with its reason: the app doesn’t ask again and hear none', async () => {
    await expect(api('/api/me')).rejects.toMatchObject({ status: 401 });
    expect(heard).toEqual(['idle']);
    expect(fetched).toEqual(['/api/auth/refresh', '/api/me']);
  });
});
