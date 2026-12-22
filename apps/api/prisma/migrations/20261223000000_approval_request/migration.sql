-- Two-person approval (the owner's decision 3): changes to the whole organization wait for a second
-- person. A new table, and the organization's designated second approver (null: none named).
-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "secondApproverId" UUID;

-- CreateTable
CREATE TABLE "ApprovalRequest" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "subject" TEXT NOT NULL DEFAULT '',
    "payload" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "requestedById" UUID,
    "requestedByAdminId" UUID,
    "decidedById" UUID,
    "decidedByAdminId" UUID,
    "decidedAt" TIMESTAMPTZ(3),
    "note" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApprovalRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ApprovalRequest_tenantId_status_createdAt_idx" ON "ApprovalRequest"("tenantId", "status", "createdAt");
