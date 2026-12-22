-- When an account's single sign-on link last met the linking rule (PR #107, SEC-06). Additive only:
-- a nullable column, so no row is rewritten. Links made before it stay null until the worker's daily
-- check either clears them or keeps and stamps them (services/auth/ssoLinks.ts).
ALTER TABLE "User" ADD COLUMN "ssoLinkCheckedAt" TIMESTAMPTZ(3);
