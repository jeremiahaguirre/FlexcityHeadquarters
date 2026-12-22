-- What a family typed on the online sign-up form (address, child's name and birth date), as a hash, to
-- recognize the same sign-up sent again after staff corrected the file (SEC-27). Additive only:
-- registrations made before this have none and are recognized by their file, as until now.
-- AlterTable
ALTER TABLE "LessonEnrollment" ADD COLUMN "signupKey" TEXT;
