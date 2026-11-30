import { describe, expect, it } from 'vitest';
import { announcementsView } from './announcements';

describe('what the announcements list shows', () => {
  it('on the Announcements page, a failed request says so and offers a retry instead of a blank page', () => {
    expect(announcementsView({ all: true, loaded: false, error: true, shown: 0 })).toBe('error');
  });
  it('on the Announcements page: loading, nothing yet, or the list', () => {
    expect(announcementsView({ all: true, loaded: false, error: false, shown: 0 })).toBe('loading');
    expect(announcementsView({ all: true, loaded: true, error: false, shown: 0 })).toBe('empty');
    expect(announcementsView({ all: true, loaded: true, error: false, shown: 2 })).toBe('list');
    // Already shown, then a reload failed: keep showing what was read.
    expect(announcementsView({ all: true, loaded: true, error: true, shown: 2 })).toBe('list');
  });
  it('on Today it is one card among many: nothing unless there is something to read', () => {
    expect(announcementsView({ all: false, loaded: false, error: true, shown: 0 })).toBe('hidden');
    expect(announcementsView({ all: false, loaded: true, error: false, shown: 0 })).toBe('hidden');
    expect(announcementsView({ all: false, loaded: true, error: false, shown: 1 })).toBe('list');
  });
});
