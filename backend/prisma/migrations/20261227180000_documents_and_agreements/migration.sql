-- Group G: the text of a lease's agreement, frozen at activation, and what a document may be.
-- Nothing has written "Document" yet (pre-check in the group G report), so no existing row can
-- break a CHECK.

-- CreateTable
CREATE TABLE "LeaseAgreement" (
    "leaseId" UUID NOT NULL,
    "content" JSONB NOT NULL,
    "atActivation" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaseAgreement_pkey" PRIMARY KEY ("leaseId")
);

-- AddForeignKey
ALTER TABLE "LeaseAgreement" ADD CONSTRAINT "LeaseAgreement_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "Lease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- What was uploaded: 10 MB at most, and one of four types (checked with Cloudinary, not taken
-- from the browser).
ALTER TABLE "Document" ADD CONSTRAINT "Document_file" CHECK (
  "sizeBytes" BETWEEN 1 AND 10485760
  AND "mimeType" IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp'));

-- Each kind of paper hangs on the record it's about; OTHER goes anywhere.
ALTER TABLE "Document" ADD CONSTRAINT "Document_category" CHECK (
  CASE "category"
    WHEN 'SIGNED_AGREEMENT' THEN "leaseId" IS NOT NULL
    WHEN 'ID_PROOF' THEN "tenantId" IS NOT NULL
    WHEN 'EXPENSE_RECEIPT' THEN "expenseId" IS NOT NULL
    WHEN 'MAINTENANCE_PHOTO' THEN "maintenanceRequestId" IS NOT NULL AND "mimeType" <> 'application/pdf'
    WHEN 'OTHER' THEN TRUE
    ELSE FALSE -- LEASE_AGREEMENT: drawn from "LeaseAgreement", never uploaded
  END);

-- Only these three belong to somebody who could see it: a building, a flat or an expense doesn't.
ALTER TABLE "Document" ADD CONSTRAINT "Document_visible" CHECK (
  NOT "visibleToTenant"
  OR "tenantId" IS NOT NULL OR "leaseId" IS NOT NULL OR "maintenanceRequestId" IS NOT NULL);
