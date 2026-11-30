-- What an identity provider proved at single sign-on, kept on the hand-off code and the session, so
-- the passkey rule for passkey-mandatory roles (ASVS 6.8.4) is applied on every request.
-- Additive: older code ignores both columns.
ALTER TABLE "AuthToken" ADD COLUMN "ssoStrength" TEXT;

ALTER TABLE "RefreshToken" ADD COLUMN "ssoStrength" TEXT;

-- Sessions that already exist when this ships carry no recorded proof, and a refresh would keep
-- their second factor forever. Any open session of a person linked to single sign-on that holds a
-- second factor is marked 'weak': staff keep it (the staff rule is unchanged), people with manager-
-- or admin-level powers confirm once with a passkey, which clears the mark. Nobody is signed out.
-- migration-safety: one-off backfill of a column this migration adds, touching only open, unrevoked sessions of SSO-linked users
UPDATE "RefreshToken" SET "ssoStrength" = 'weak'
WHERE "revokedAt" IS NULL AND "mfaAt" IS NOT NULL AND "ssoStrength" IS NULL
  AND "userId" IN (SELECT "id" FROM "User" WHERE "ssoSubject" IS NOT NULL);
