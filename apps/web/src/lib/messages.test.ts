import { describe, expect, it } from 'vitest';
import { type ChatMessage, mergeMessages } from './messages';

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
