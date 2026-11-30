-- What an identity provider proved at single sign-on, kept on the hand-off code and the session, so
-- the passkey rule for passkey-mandatory roles (ASVS 6.8.4) is applied on every request.
-- Additive: older code ignores both columns.
ALTER TABLE "AuthToken" ADD COLUMN "ssoStrength" TEXT;

ALTER TABLE "RefreshToken" ADD COLUMN "ssoStrength" TEXT;

-- Sessions that already exist when this ships carry no recorded proof, and a refresh would keep
-- them outside the rule for as long as they refresh. Every open session of a person linked to single
-- sign-on is marked 'legacy', with or without a second factor. The rule treats it as 'weak': staff
-- are unaffected (the staff rule is unchanged), and people with manager- or admin-level powers
-- confirm once with a passkey, which clears the mark. Unlike a real SSO sign-in, a 'legacy' session
-- may have been a password sign-in, so the code-first rule for a first passkey still applies to it.
-- Nobody is signed out.
-- migration-safety: one-off backfill of a column this migration adds, touching only open, unrevoked sessions of SSO-linked users
UPDATE "RefreshToken" SET "ssoStrength" = 'legacy'
WHERE "revokedAt" IS NULL AND "ssoStrength" IS NULL
  AND "userId" IN (SELECT "id" FROM "User" WHERE "ssoSubject" IS NOT NULL);
