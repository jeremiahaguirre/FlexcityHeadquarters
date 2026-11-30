import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROLE_PERMISSIONS } from '../../../api/src/auth/permissions';
import { loadFixtures, type DemoRole } from './demoFixtures';

/**
 * The demo replays notifications recorded on a real stack. They must follow the links the API sends
 * today (notificationLinks.test.ts covers the API), or the demo's bell keeps opening the old pages.
 */
const APP = join(__dirname, '..', 'app');
const GROUPS = ['', ...readdirSync(APP).filter((d) => /^\(.+\)$/.test(d))];
const page = (link: string) => {
  const path = link.split(/[?#]/)[0]!;
  return GROUPS.some((g) => existsSync(join(APP, g, ...path.split('/').filter(Boolean), 'page.tsx')));
};
const ROLES: Record<DemoRole, keyof typeof ROLE_PERMISSIONS> = { guard: 'STAFF', supervisor: 'AQUATIC_SUPERVISOR', hr: 'HR_ADMIN', frontdesk: 'FRONT_DESK', steward: 'UNION_STEWARD', waterworks: 'EMPLOYEE' };
interface Note { type: string; link: string | null }

describe('demo notifications', () => {
  for (const [role, access] of Object.entries(ROLES) as Array<[DemoRole, keyof typeof ROLE_PERMISSIONS]>) {
    it(`${role}: each recorded notification opens a page they can use`, async () => {
      const data = await loadFixtures(role);
      const items = (data.get('/api/notifications') as { items: Note[] }).items;
      expect(items.filter((n) => n.link && !page(n.link)).map((n) => n.link)).toEqual([]);
      // Announcements open the Announcements page, which every role can open, and it has something to show.
      const announcements = items.filter((n) => n.type === 'announcement');
      expect(announcements.map((n) => n.link)).toEqual(announcements.map(() => '/announcements'));
      if (announcements.length) expect((data.get('/api/me/announcements') as unknown[] | undefined)?.length ?? 0).toBeGreaterThan(0);
      // Deck is for those who run the rotation.
      const perms = new Set<string>(ROLE_PERMISSIONS[access]);
      for (const n of items.filter((x) => x.type === 'rotation_overdue')) expect(n.link).toBe(perms.has('deck.rotate') ? '/deck' : '/today');
    });
  }
});
