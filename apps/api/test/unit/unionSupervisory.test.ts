/**
 * The Union Hub's role-change triggers (db/union_hub.sql) decide who manages staff with their own
 * copy of the app's SUPERVISORY permissions: the two must stay the same (SEC-23).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SUPERVISORY } from '../../src/services/people/customRoles.js';

describe('the union hub’s list of supervisory permissions', () => {
  it('is the app’s SUPERVISORY list', () => {
    const sql = readFileSync(new URL('../../db/union_hub.sql', import.meta.url), 'utf8');
    const body = /FUNCTION union_hub\.supervisory_permissions\(\)[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/.exec(sql)?.[1];
    expect(body).toBeDefined();
    const inSql = [...body!.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    expect(inSql).toEqual([...SUPERVISORY].sort());
  });
});
