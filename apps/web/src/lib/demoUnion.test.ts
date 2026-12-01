import { describe, expect, it } from 'vitest';
import hr from './demo-fixtures/hr.json';
import steward from './demo-fixtures/steward.json';

/**
 * The demo steward's Members tab follows the API's rule (services/union/unionHub.ts directory): staff HR
 * marked as union members, and everyone already in the local. HR's recorded staff records say who is marked.
 */
describe('demo: the union directory', () => {
  it('lists only staff HR marked as union members, plus current members', () => {
    const responses = steward.responses as Record<string, unknown>;
    const staff = hr.responses as Record<string, unknown>;
    const key = Object.keys(responses).find((k) => /^\/api\/union\/locals\/[^/]+\/directory$/.test(k));
    expect(key).toBeDefined();
    const people = responses[key!] as Array<{ id: string; name: string; member: boolean }>;
    expect(people.length).toBeGreaterThan(0);
    const unmarked = people.filter((p) => !p.member && (staff[`/api/users/${p.id}`] as { unionMember?: boolean } | undefined)?.unionMember !== true);
    expect(unmarked.map((p) => p.name)).toEqual([]);
  });
});
