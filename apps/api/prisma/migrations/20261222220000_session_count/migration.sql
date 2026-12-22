-- How many sign-ins a person can have at once (the owner's decision 2). New nullable columns only:
-- a session from before this takes its place at its next request.
ALTER TABLE "UserSession" ADD COLUMN "admittedAt" TIMESTAMPTZ(3), ADD COLUMN "device" TEXT;
ALTER TABLE "TrustedDevice" ADD COLUMN "device" TEXT, ADD COLUMN "sessionId" UUID;
