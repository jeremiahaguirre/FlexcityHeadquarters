import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('window', { location: { hostname: 'otterbrook.example.ca' } });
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
});
