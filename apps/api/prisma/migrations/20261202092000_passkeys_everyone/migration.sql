-- Passkeys for every city staff role (D-38) and passkey reset links (D-35). Additive only.
-- migration-safety: new nullable column and a column with a default on "RefreshToken" and "Tenant": no row is rewritten (Postgres 11+ stores the default).
-- AlterEnum
ALTER TYPE "AuthTokenPurpose" ADD VALUE 'PASSKEY_RESET';

-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "passkeysRequired" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "RefreshToken" ADD COLUMN     "passkeyAt" TIMESTAMPTZ(3);

