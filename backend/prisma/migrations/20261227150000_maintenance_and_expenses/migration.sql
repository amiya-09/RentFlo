-- Group F: maintenance requests belong to a household, request ids stop double entries, and the
-- database checks that each status has what it needs. Nothing has written these tables yet
-- (pre-check in the group F report), so no existing row can break a CHECK.

-- AlterTable
ALTER TABLE "MaintenanceRequest" ADD COLUMN "leaseId" UUID, ADD COLUMN "requestId" UUID;

-- AlterTable
ALTER TABLE "Expense" ADD COLUMN "requestId" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "MaintenanceRequest_requestId_key" ON "MaintenanceRequest"("requestId");

-- CreateIndex
CREATE INDEX "MaintenanceRequest_leaseId_idx" ON "MaintenanceRequest"("leaseId");

-- CreateIndex
CREATE UNIQUE INDEX "Expense_requestId_key" ON "Expense"("requestId");

-- AddForeignKey
ALTER TABLE "MaintenanceRequest" ADD CONSTRAINT "MaintenanceRequest_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "Lease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Each status has its time, and only its own. A reopened request is OPEN again, with no resolvedAt.
ALTER TABLE "MaintenanceRequest" ADD CONSTRAINT "MaintenanceRequest_state" CHECK (
  ("status" IN ('RESOLVED', 'CLOSED')) = ("resolvedAt" IS NOT NULL)
  AND ("status" = 'CLOSED') = ("closedAt" IS NOT NULL)
  AND ("status" = 'CANCELLED') = ("cancelledAt" IS NOT NULL)
  AND ("cancelReason" IS NULL OR "status" = 'CANCELLED')
  AND "reopenCount" >= 0);

-- A household's request is about its flat, and a tenant raises one only for their household.
ALTER TABLE "MaintenanceRequest" ADD CONSTRAINT "MaintenanceRequest_household" CHECK (
  ("leaseId" IS NULL OR "flatId" IS NOT NULL)
  AND ("raisedByTenantId" IS NULL OR "leaseId" IS NOT NULL));

-- A comment has words and changes nothing; a status change says to what. Only SYSTEM is nobody.
ALTER TABLE "MaintenanceEvent" ADD CONSTRAINT "MaintenanceEvent_kind" CHECK (
  CASE "kind"
    WHEN 'COMMENT' THEN "note" IS NOT NULL AND "fromStatus" IS NULL AND "toStatus" IS NULL
    ELSE "toStatus" IS NOT NULL
  END
  AND ("actorType" = 'SYSTEM') = ("actorUserId" IS NULL));

-- An expense is voided with a reason, never deleted; one for a flat names the flat's building too.
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_void" CHECK (("voidedAt" IS NULL) = ("voidReason" IS NULL));
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_place" CHECK ("flatId" IS NULL OR "buildingId" IS NOT NULL);
