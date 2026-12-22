import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderEmail } from '../../src/services/notifications/mailer.js';
import { nameKey } from '../../src/services/programs/waitlist.js';

const ROOT = join(__dirname, '../..');
const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? (n === 'generated' ? [] : files(p)) : p.endsWith('.ts') ? [p] : []; });
const lines = (re: RegExp) => files(join(ROOT, 'src')).flatMap((p) => readFileSync(p, 'utf8').split('\n').filter((l) => re.test(l)).map((l) => [relative(ROOT, p), l] as const));

describe('requests to add a guardian (SEC-27)', () => {
  it('a family file is made only at the desk, or by the sign-up form, which marks it as unchecked; nothing changes that mark', () => {
    // Families not marked ONLINE are emailed other people's details (checkedFamilies in signup.ts). A new
    // way to make a file (an import, an API) must mark it ONLINE unless member services check each family.
    const made = lines(/household\.(create|createMany|upsert)\(/);
    expect(made.map(([f]) => f).sort()).toEqual(['src/routes/members.ts', 'src/routes/signup.ts']);
    expect(made.find(([f]) => f.endsWith('signup.ts'))![1]).toContain("source: 'ONLINE'");
    expect(made.find(([f]) => f.endsWith('members.ts'))![1]).not.toContain('source');
    const changed = lines(/household\.update(Many)?\(/);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.filter(([, l]) => /source/.test(l))).toEqual([]);
    expect(readFileSync(join(ROOT, 'src/routes/members.ts'), 'utf8').match(/const householdBody = z\.object\(\{[\s\S]*?\}\);/)![0]).not.toContain('source');
  });

  it('the approval email says where the child stands after the decision, and what is owed only when it is', () => {
    const p = { organization: 'City', participant: 'Léa Tremblay', set: 'Preschool 2', reference: '', status: 'ENROLLED', already: true, owed: '' };
    for (const [locale, already, pay, wait] of [['en-CA', 'was already registered', 'payment details in your first email apply', 'on the waitlist for Preschool 2'], ['fr-CA', 'était déjà inscrit', 'modalités de paiement de votre premier courriel', 'sur la liste d’attente de Preschool 2']] as const) {
      const text = (registered?: string) => renderEmail('signup_guardian_approved', locale, { ...p, ...(registered ? { status: registered, already: false, reference: 'R-ABC234', owed: registered === 'ENROLLED' ? '$95.00' : '' } : {}) }).text;
      expect(text()).toContain(already);
      expect(text()).not.toMatch(/R-|\$|: \./);
      expect(text('ENROLLED')).toContain('$95.00');
      expect(text('ENROLLED')).toContain(pay);
      expect(text('WAITLISTED')).toContain(wait);
      for (const status of ['ENROLLED', 'WAITLISTED']) {
        expect(text(status)).toContain('R-ABC234');
        expect(text(status)).not.toContain(already);
      }
    }
  });

  it('names are compared without case, accents or punctuation, and never as an empty name', () => {
    expect(new Set(['Léa Roy-Côté', 'lea roy côte', 'LÉA  ROY COTE', 'Le\u0301a Roy\u2010Cote'].map(nameKey)).size).toBe(1);
    expect(nameKey('Léa Roy')).not.toBe(nameKey('Lia Roy'));
    expect(nameKey('% %')).not.toBe(nameKey('_ _'));
  });
});
