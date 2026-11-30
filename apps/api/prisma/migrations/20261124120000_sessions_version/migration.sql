-- Access tokens from before a person's sessions were ended stop working (SEC-31).
ALTER TABLE "User" ADD COLUMN "sessionsVersion" INTEGER NOT NULL DEFAULT 0;
