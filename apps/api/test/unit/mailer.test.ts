import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hasEmailTemplate, renderEmail } from '../../src/services/notifications/mailer.js';

describe('email templates', () => {
  it('has a template for every email the notifier queues', () => {
    const src = readFileSync('src/services/notifications/notifier.ts', 'utf8');
    const used = [...src.matchAll(/email: '([a-z_]+)'/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(0);
    for (const t of used) expect(hasEmailTemplate(t), t).toBe(true);
  });

  it('tells an administrator whose passkeys were reset how to get in when single sign-on is off, in both languages', () => {
    expect(renderEmail('sso_passkeys_removed_relink', 'en-CA', {}).text).toContain('If single sign-on is turned off, sign in with your email and password instead');
    expect(renderEmail('sso_passkeys_removed_relink', 'fr-CA', {}).text).toContain('Si l’authentification unique est désactivée, connectez-vous plutôt avec votre courriel et votre mot de passe');
  });

  it('doesn’t tell someone whose link stays to link their account again, in both languages', () => {
    const [en, fr] = (['en-CA', 'fr-CA'] as const).map((l) => renderEmail('sso_passkeys_removed_link_kept', l, {}).text);
    expect(en).toContain('Your single sign-on link stays as it is: you don’t need to link your account again.');
    expect(fr).toContain('Votre lien à l’authentification unique reste tel quel : vous n’avez pas à relier votre compte de nouveau.');
    // Where single sign-on is enforced, a custom-role administrator's password is refused.
    expect(en).toContain('use single sign-on as usual. If single sign-on is turned off, sign in with your email and password instead');
    expect(fr).toContain('utilisez l’authentification unique comme d’habitude. Si elle est désactivée, connectez-vous plutôt avec votre courriel et votre mot de passe');
  });

  it('renders French for French-speaking staff', () => {
    expect(renderEmail('time_off_decided', 'fr-CA', { status: 'APPROVED' }).subject).toBe('Votre demande de congé a été approuvée');
    expect(renderEmail('time_off_decided', 'en-CA', { status: 'DENIED' }).subject).toBe('Your time-off request was declined');
  });

  it('refuses unknown templates', () => {
    expect(() => renderEmail('nope', 'en-CA', {})).toThrow(/Unknown email template/);
  });
});
