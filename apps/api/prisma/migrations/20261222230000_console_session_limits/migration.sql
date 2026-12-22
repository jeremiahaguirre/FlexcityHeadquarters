-- Automatic sign-out for the Dev console (the owner's decision 2). New columns only: a session from
-- before this counts as used when the migration runs, and the running version keeps working.
ALTER TABLE "PlatformSession" ADD COLUMN "lastActiveAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ADD COLUMN "endedReason" TEXT;
