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
});
