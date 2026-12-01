import { describe, expect, it } from 'vitest';
import { pushPayload } from '../../src/services/notifications/push.js';

describe('push notices when approved time off changes', () => {
  const generic = { en: pushPayload({ id: 'x', type: 'not_a_real_type', link: null }, 'en-CA').title, fr: pushPayload({ id: 'x', type: 'not_a_real_type', link: null }, 'fr-CA').title };

  it('have their own title and text in English and French, not the generic "new message"', () => {
    for (const type of ['time_off_cancelled', 'time_off_revoked', 'time_off_shortened']) {
      const en = pushPayload({ id: '1', type, link: '/time-off' }, 'en-CA');
      const fr = pushPayload({ id: '1', type, link: '/time-off' }, 'fr-CA');
      expect(en.title, type).not.toBe(generic.en);
      expect(fr.title, type).not.toBe(generic.fr);
      expect(fr.body, type).not.toBe(en.body);
    }
    expect(pushPayload({ id: '1', type: 'time_off_shortened', link: '/time-off' }, 'en-CA').title).toBe('Time off shortened');
    expect(pushPayload({ id: '1', type: 'time_off_revoked', link: '/time-off' }, 'fr-CA').title).toBe('Congé annulé');
  });
});
