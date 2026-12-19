-- The Owner has dealt with a capture that didn't match its payment (piece 34a). One file: the
-- new audit action isn't used by any CHECK, so Postgres can add it in the same transaction.
ALTER TYPE "AuditAction" ADD VALUE 'CAPTURE_PROBLEM_RESOLVED';

-- When, and what the Owner did about it. Null on every existing row.
ALTER TABLE "Payment" ADD COLUMN "captureResolvedAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN "captureResolutionNote" TEXT;

-- Resolved means both, and only a payment that has a problem can be resolved. The problem itself
-- stays: Payment_capture_problem then still refuses to mark the payment paid. Only IS NULL
-- tests, so the condition can't come out as NULL, which a CHECK would accept.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_capture_resolution" CHECK (
  ("captureResolvedAt" IS NULL) = ("captureResolutionNote" IS NULL)
  AND ("captureResolvedAt" IS NULL OR "captureProblem" IS NOT NULL)
);
