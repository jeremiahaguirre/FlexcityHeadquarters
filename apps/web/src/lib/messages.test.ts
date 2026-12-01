import { describe, expect, it } from 'vitest';
import { type ChatMessage, applyLatestPage, mergeMessages } from './messages';

const msg = (n: number, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${n}`,
  authorId: 'u1',
  author: 'Sam',
  mine: false,
  text: `message ${n}`,
  removed: false,
  createdAt: new Date(Date.UTC(2026, 10, 1, 8, 0, n)).toISOString(),
  editedAt: null,
  attachment: null,
  canEdit: false,
  ...over,
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const ids = (list: ChatMessage[]) => list.map((m) => m.id);

describe('the messages a conversation keeps on screen', () => {
  it('keeps messages pushed off the latest page after earlier ones were loaded', () => {
    // 100 messages: the latest page is 51–100, and the reader loaded 1–50.
    let shown = mergeMessages(range(51, 100), range(1, 50));
    // Three new messages: the latest page is now 54–103.
    shown = mergeMessages(shown, range(54, 103));
    expect(ids(shown)).toEqual(ids(range(1, 103)));
  });

  it('a fresher copy replaces a message in place (edited or removed), wherever it is', () => {
    const shown = mergeMessages(range(1, 5), [msg(2, { removed: true, text: null }), msg(4, { text: 'fixed', editedAt: '2026-11-01T09:00:00.000Z' })]);
    expect(ids(shown)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect(shown[1]).toMatchObject({ removed: true, text: null });
    expect(shown[3]).toMatchObject({ text: 'fixed' });
  });

  it('orders by time, then id, whatever order pages arrive in', () => {
    expect(ids(mergeMessages(range(6, 8), range(1, 5)))).toEqual(ids(range(1, 8)));
  });
});

describe('a refreshed latest page that no longer meets what is on screen', () => {
  it('starts over from that page, with earlier messages still reachable, instead of leaving a silent gap', () => {
    // Showing 151–200; while offline 201–260 arrive; the reconnect refresh returns 211–260 (more above).
    const kept = applyLatestPage({ messages: [], more: null }, { messages: range(151, 200), more: true });
    const next = applyLatestPage(kept, { messages: range(211, 260), more: true });
    expect(ids(next.messages)).toEqual(ids(range(211, 260)));
    expect(next.more).toBe(true);
  });

  it('merges a page that overlaps, keeping what was loaded earlier and whether there is more above', () => {
    const loaded = { messages: range(1, 100), more: false };
    const next = applyLatestPage(loaded, { messages: range(54, 103), more: true });
    expect(ids(next.messages)).toEqual(ids(range(1, 103)));
    expect(next.more).toBe(false);
  });
});
