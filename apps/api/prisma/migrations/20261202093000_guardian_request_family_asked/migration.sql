-- Requests to add a guardian (SEC-27): the child as typed, to recognize a second try; the rest of the
-- form, in case the request becomes the child's registration; and whether the family on file was
-- emailed the link. Additive only: links made before this stop working (the default
-- is false) and those requests stay with member services.
-- AlterTable
ALTER TABLE "GuardianRequest" ADD COLUMN "participantName" TEXT;
ALTER TABLE "GuardianRequest" ADD COLUMN "participantBirthDate" DATE;
ALTER TABLE "GuardianRequest" ADD COLUMN "familyDetails" JSONB;
ALTER TABLE "GuardianRequest" ADD COLUMN "familyAsked" BOOLEAN NOT NULL DEFAULT false;
