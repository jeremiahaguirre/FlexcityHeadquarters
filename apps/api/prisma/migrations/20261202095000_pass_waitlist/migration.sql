-- Front-desk staff may pass the waitlist or use a held spot, with a reason (the owner's decision,
-- 22 December 2026). Additive only: no registration has passed the line, and no request lost its
-- spot, before this.
-- AlterTable
ALTER TABLE "GuardianRequest" ADD COLUMN "spotTakenAt" TIMESTAMPTZ(3);
-- AlterTable
ALTER TABLE "LessonEnrollment" ADD COLUMN "passedLineAt" TIMESTAMPTZ(3);
