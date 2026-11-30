-- What an identity provider proved at single sign-on, kept on the hand-off code and the session, so
-- the passkey rule for passkey-mandatory roles (ASVS 6.8.4) is applied on every request.
-- Additive: older code ignores both columns.
ALTER TABLE "AuthToken" ADD COLUMN "ssoStrength" TEXT;

ALTER TABLE "RefreshToken" ADD COLUMN "ssoStrength" TEXT;

-- Sessions that already exist when this ships carry no recorded proof, and a refresh would keep
-- them outside the rule for as long as they refresh. Every open session of a person linked to single
-- sign-on is marked 'weak', with or without a second factor: staff are unaffected (the staff rule is
-- unchanged), and people with manager- or admin-level powers confirm once with a passkey, which
-- clears the mark. This includes such a person's password or passkey sign-ins; a passkey sign-in
-- confirms with the same passkey. Nobody is signed out.
-- migration-safety: one-off backfill of a column this migration adds, touching only open, unrevoked sessions of SSO-linked users
UPDATE "RefreshToken" SET "ssoStrength" = 'weak'
WHERE "revokedAt" IS NULL AND "ssoStrength" IS NULL
  AND "userId" IN (SELECT "id" FROM "User" WHERE "ssoSubject" IS NOT NULL);
