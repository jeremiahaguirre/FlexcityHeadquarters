import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});
const post = vi.fn();
vi.mock('./api', () => ({ api: (...a: unknown[]) => post(...a) }));

const { enqueue, queued, syncQueue } = await import('./offlineAttendance');

describe('offline attendance queue', () => {
  beforeEach(() => {
    store.clear();
    post.mockReset();
  });

  it('keeps only the newest tap per swimmer and session', () => {
    enqueue('a', { enrollmentId: 'e1', sessionDate: '2026-11-03', status: 'ABSENT' });
    enqueue('a', { enrollmentId: 'e1', sessionDate: '2026-11-03', status: 'PRESENT' });
    enqueue('a', { enrollmentId: 'e2', sessionDate: '2026-11-03', status: 'PRESENT' });
    expect(queued('a').map((q) => [q.enrollmentId, q.status])).toEqual([
      ['e1', 'PRESENT'],
      ['e2', 'PRESENT'],
    ]);
  });

  it('removes marks the server acknowledged and keeps everything when offline', async () => {
    const a = enqueue('a', { enrollmentId: 'e1', sessionDate: '2026-11-03', status: 'PRESENT' });
    post.mockRejectedValueOnce(new Error('offline'));
    expect(await syncQueue('a')).toBe(1);
    post.mockResolvedValueOnce({ results: [{ clientId: a.clientId, outcome: 'saved' }] });
    expect(await syncQueue('a')).toBe(0);
  });

  it('one instructor’s waiting marks are never sent, or dropped, by the next one on the phone', async () => {
    enqueue('a', { enrollmentId: 'e1', sessionDate: '2026-11-03', status: 'PRESENT' });
    expect(await syncQueue('b')).toBe(0);
    expect(post).not.toHaveBeenCalled();
    expect(queued('a')).toHaveLength(1);
  });

  it('marks waiting from the version before, kept for the whole phone, are sent and leave nothing behind', async () => {
    store.set('fh-attendance-queue', JSON.stringify([{ clientId: 'old', enrollmentId: 'e1', sessionDate: '2026-11-03', status: 'PRESENT', recordedAt: '2026-11-03T17:00:00.000Z' }]));
    post.mockRejectedValueOnce(new Error('offline'));
    expect(await syncQueue('a')).toBe(1);
    post.mockResolvedValueOnce({ results: [{ clientId: 'old', outcome: 'saved' }] });
    expect(await syncQueue('a')).toBe(0);
    expect(post).toHaveBeenLastCalledWith('/api/lessons/attendance', expect.objectContaining({ body: [expect.objectContaining({ clientId: 'old' })] }));
    expect(store.has('fh-attendance-queue')).toBe(false);
  });

  it('marks from the version before that someone else can’t send stay for the instructor', async () => {
    store.set('fh-attendance-queue', JSON.stringify([{ clientId: 'old', enrollmentId: 'e1', sessionDate: '2026-11-03', status: 'PRESENT', recordedAt: '2026-11-03T17:00:00.000Z' }]));
    post.mockResolvedValueOnce({ results: [{ clientId: 'old', outcome: 'not_your_session' }] });
    expect(await syncQueue('lifeguard')).toBe(0);
    expect(queued('lifeguard')).toEqual([]);
    post.mockResolvedValueOnce({ results: [{ clientId: 'old', outcome: 'saved' }] });
    expect(await syncQueue('instructor')).toBe(0);
    expect(post).toHaveBeenCalledTimes(2);
    expect(store.has('fh-attendance-queue')).toBe(false);
  });

  it('a full phone loses none of them', async () => {
    const mine = enqueue('a', { enrollmentId: 'e2', sessionDate: '2026-11-03', status: 'PRESENT' });
    store.set('fh-attendance-queue', JSON.stringify([{ clientId: 'old', enrollmentId: 'e1', sessionDate: '2026-11-03', status: 'PRESENT', recordedAt: '2026-11-03T17:00:00.000Z' }]));
    const set = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    post.mockRejectedValue(new Error('offline'));
    expect(await syncQueue('a')).toBe(2);
    set.mockRestore();
    expect(queued('a').map((q) => q.clientId)).toEqual([mine.clientId]);
    expect(store.get('fh-attendance-queue')).toContain('old');
  });
});
