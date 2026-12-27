-- Group H: request ids on charges and credit notes, why a draft was cancelled, and who dealt
-- with a webhook problem. Only new, empty columns, so no existing row can break a CHECK.

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN "requestId" UUID;

-- AlterTable
ALTER TABLE "Lease" ADD COLUMN "cancelReason" TEXT;

-- AlterTable
ALTER TABLE "WebhookEvent" ADD COLUMN "resolvedAt" TIMESTAMP(3),
ADD COLUMN "resolvedByUserId" UUID,
ADD COLUMN "resolutionNote" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_requestId_key" ON "Invoice"("requestId");

-- Only a charge is raised from a form. Rent has its own guard against doubles (one per month).
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_request_id" CHECK (
  "requestId" IS NULL OR "type" = 'CHARGE');

ALTER TABLE "Lease" ADD CONSTRAINT "Lease_cancel_reason" CHECK (
  "cancelReason" IS NULL OR "status" = 'CANCELLED');

-- Dealt with: all three or none, and only an event that had a problem.
ALTER TABLE "WebhookEvent" ADD CONSTRAINT "WebhookEvent_resolved" CHECK (
  ("resolvedAt" IS NOT NULL) = ("resolvedByUserId" IS NOT NULL)
  AND ("resolvedAt" IS NOT NULL) = ("resolutionNote" IS NOT NULL)
  AND ("resolvedAt" IS NULL OR "error" IS NOT NULL));

-- As before, except the request id: still required on a REFUND, now allowed on a CREDIT_NOTE
-- (the app's own notes, at move-out, have none), and refused on every other row.
ALTER TABLE "CreditTransaction" DROP CONSTRAINT "CreditTransaction_links";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_links" CHECK (
  ("type" <> 'CREDIT_NOTE' OR ("invoiceId" IS NOT NULL AND "reason" IS NOT NULL))
  AND ("type" IN ('CREDIT_NOTE', 'REFUND')) = ("number" IS NOT NULL)
  AND ("type" NOT IN ('OVERPAYMENT', 'APPLIED', 'REVERSAL', 'APPLIED_REVERSAL', 'SETTLEMENT_RETURN')
    OR "paymentId" IS NOT NULL)
  AND ("type" NOT IN ('REVERSAL', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN', 'DEPOSIT_RELEASE', 'REFUND_RETURN')
    OR "reason" IS NOT NULL)
  AND ("type" <> 'REFUND' OR "requestId" IS NOT NULL)
  AND ("type" IN ('CREDIT_NOTE', 'REFUND') OR "requestId" IS NULL)
  AND ("type" = 'REFUND') = ("payeeTenantId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("refundMethod" IS NOT NULL)
  AND ("type" = 'REFUND_REVERSAL') = ("reversesId" IS NOT NULL)
);
