import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('window', { location: { hostname: 'otterbrook.example.ca' } });
const stored = new Map<string, string>();
vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });
const { ApiError } = await import('./apiError');
const q = await import('./quick');

const answer = (status: number, body?: unknown) => ({ ok: status < 400, status, statusText: 'x', json: async () => body });
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

describe('quick punch client', () => {
  beforeEach(() => fetchMock.mockReset());

  it('sends only the quick token it was given, never the app’s session', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, { accessToken: 'short' })).mockResolvedValueOnce(answer(200, { userId: 'u1' }));
    const token = await q.unlockWithPin('4826');
    await q.quickState(token);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/quick/unlock');
    expect(fetchMock.mock.calls[0]![1].headers.authorization).toBeUndefined();
    expect(fetchMock.mock.calls[1]![1].headers).toMatchObject({ authorization: 'Bearer short', 'x-tenant-subdomain': 'otterbrook' });
  });

  it('an unknown device or an API problem leaves only the sign-in form', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, null));
    expect(await q.quickPerson()).toBeNull();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await q.quickPerson()).toBeNull();
  });

  it('a refusal keeps its code; only no answer keeps the punch for later', async () => {
    fetchMock.mockResolvedValueOnce(answer(401, { code: 'QUICK_WRONG_PIN', message: 'x' }));
    await expect(q.unlockWithPin('1111')).rejects.toMatchObject({ code: 'QUICK_WRONG_PIN' });
    expect(q.unreachable(new TypeError('Failed to fetch'))).toBe(true);
    expect(q.unreachable(new ApiError(503, 'BUSY', 'x'))).toBe(true);
    expect(q.unreachable(new ApiError(409, 'ALREADY_CLOCKED_IN', 'x'))).toBe(false);
  });

  it('a punch kept on the phone goes first; while it can’t be sent, no new one is offered', async () => {
    const { enqueuePunch, waitingCount } = await import('./offlinePunches');
    enqueuePunch('u1', { clientId: 'out-1', kind: 'out', occurredAt: '2026-12-22T18:00:00.000Z' });
    fetchMock.mockResolvedValueOnce(answer(200, { userId: 'u1' })).mockResolvedValueOnce(answer(503, { code: 'BUSY', message: 'x' }));
    expect(await q.openQuick('short')).toMatchObject({ sent: 0, waiting: 1 });
    fetchMock.mockResolvedValueOnce(answer(200, { userId: 'u1' })).mockResolvedValueOnce(answer(200, {})).mockResolvedValueOnce(answer(200, { userId: 'u1', open: null }));
    expect(await q.openQuick('short')).toMatchObject({ sent: 1, waiting: 0, state: { open: null } });
    expect(waitingCount('u1')).toBe(0);
    // One the API refuses is reported, and no longer holds up the next.
    enqueuePunch('u1', { clientId: 'in-2', kind: 'in', occurredAt: '2026-12-22T19:00:00.000Z' });
    fetchMock.mockResolvedValueOnce(answer(200, { userId: 'u1' })).mockResolvedValueOnce(answer(409, { code: 'ALREADY_CLOCKED_IN', message: 'x' }));
    expect(await q.openQuick('short')).toMatchObject({ sent: 0, waiting: 0, rejected: 1 });
    // One held up by an agreement to sign waits, and says so.
    enqueuePunch('u1', { clientId: 'in-3', kind: 'in', occurredAt: '2026-12-22T20:00:00.000Z' });
    fetchMock.mockResolvedValueOnce(answer(200, { userId: 'u1' })).mockResolvedValueOnce(answer(428, { code: 'CONSENT_REQUIRED', message: 'x' }));
    expect(await q.openQuick('short')).toMatchObject({ sent: 0, waiting: 1, rejected: 0, consent: true });
  });
});
