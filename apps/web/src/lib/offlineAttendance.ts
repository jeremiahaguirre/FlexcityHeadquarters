'use client';

import { api } from './api';

/**
 * On-deck attendance that survives poor Wi-Fi.
 * - Rosters are cached on the device after every successful load.
 * - Each tap is queued locally with its own id and timestamp, then uploaded.
 *   The server treats a re-sent id as already saved and keeps the latest tap,
 *   so retries are always safe.
 * - The queue is kept per person: someone else signing in on the same phone (after an automatic
 *   sign-out, for example) never sends, or loses, another instructor's marks.
 */
export type Status = 'PRESENT' | 'ABSENT' | 'EXCUSED';
export interface QueuedMark {
  clientId: string;
  enrollmentId: string;
  sessionDate: string;
  status: Status;
  recordedAt: string;
}
export interface Session {
  classId: string;
  sessionDate: string;
  name: string;
  level: string | null;
  facility: { id: string; name: string };
  localStartsAt: string;
  localEndsAt: string;
  roster: Array<{ enrollmentId: string; swimmerName: string; safetyNote: string | null; status: Status | null }>;
}

const queueKey = (userId: string) => `fh-attendance-queue:${userId}`;
const SHARED = 'fh-attendance-queue';
const CACHE = 'fh-lessons-cache';

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: the queue stays in memory for this visit */
  }
}
function forget(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* storage blocked: nothing is kept anyway */
  }
}

export const queued = (userId: string): QueuedMark[] => read<QueuedMark[]>(queueKey(userId), []);
/**
 * Marks waiting from the version before, kept for the whole phone without saying whose they are. They
 * are sent with whoever is signed in, and stay for the next person when they aren't that person's to
 * send (`not_your_session`): the instructor's own sign-in still finds them.
 */
const shared = () => read<QueuedMark[]>(SHARED, []);
export const cachedSessions = (): { savedAt: string; sessions: Session[] } | null => read(CACHE, null);
export const cacheSessions = (sessions: Session[]) => write(CACHE, { savedAt: new Date().toISOString(), sessions });

export function enqueue(userId: string, m: Omit<QueuedMark, 'clientId' | 'recordedAt'>): QueuedMark {
  const mark: QueuedMark = { ...m, clientId: `${Date.now().toString(36)}-${crypto.randomUUID()}`, recordedAt: new Date().toISOString() };
  // Only the newest tap per swimmer/session needs to travel.
  const rest = queued(userId).filter((q) => !(q.enrollmentId === m.enrollmentId && q.sessionDate === m.sessionDate));
  write(queueKey(userId), [...rest, mark]);
  return mark;
}

/** Uploads marks and returns the ids to stop keeping (null: nothing was answered, keep everything for the next try). */
async function send(batch: QueuedMark[], keep: (outcome: string) => boolean): Promise<Set<string> | null> {
  if (!batch.length) return new Set();
  try {
    const r = await api<{ results: Array<{ clientId: string; outcome: string }> }>('/api/lessons/attendance', { method: 'POST', body: batch });
    return new Set(r.results.filter((x) => !keep(x.outcome)).map((x) => x.clientId));
  } catch {
    return null;
  }
}

const syncing = new Map<string, Promise<number>>();
/** Upload the queue. Returns how many marks are still waiting (0 when all synced). */
export function syncQueue(userId: string): Promise<number> {
  const running = syncing.get(userId);
  if (running) return running;
  const run = (async () => {
    const done = await send(queued(userId), () => false);
    if (done) write(queueKey(userId), queued(userId).filter((q) => !done.has(q.clientId)));
    const sent = await send(shared(), (outcome) => outcome === 'not_your_session');
    if (sent) {
      const rest = shared().filter((q) => !sent.has(q.clientId));
      if (rest.length) write(SHARED, rest);
      else forget(SHARED);
    }
    // The shared ones this person can't send aren't theirs to wait for.
    return queued(userId).length + (sent ? 0 : shared().length);
  })().finally(() => syncing.delete(userId));
  syncing.set(userId, run);
  return run;
}
