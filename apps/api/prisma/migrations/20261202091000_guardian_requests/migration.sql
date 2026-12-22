-- Requests to add a guardian to a child already registered online (SEC-27). Additive only: a new table.
-- CreateEnum
CREATE TYPE "GuardianRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "GuardianRequest" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "enrollmentId" UUID NOT NULL,
    "householdId" UUID NOT NULL,
    "classId" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "locale" TEXT NOT NULL DEFAULT 'en-CA',
    "holdsSpot" BOOLEAN NOT NULL,
    "holdUntil" TIMESTAMPTZ(3) NOT NULL,
    "status" "GuardianRequestStatus" NOT NULL DEFAULT 'PENDING',
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "decidedAt" TIMESTAMPTZ(3),
    "decidedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GuardianRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GuardianRequest_reference_key" ON "GuardianRequest"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "GuardianRequest_tokenHash_key" ON "GuardianRequest"("tokenHash");

-- CreateIndex
CREATE INDEX "GuardianRequest_tenantId_classId_holdUntil_idx" ON "GuardianRequest"("tenantId", "classId", "holdUntil");

-- CreateIndex
CREATE INDEX "GuardianRequest_tenantId_status_idx" ON "GuardianRequest"("tenantId", "status");

