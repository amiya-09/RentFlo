-- The rules for the new values (piece 28a). No row uses them yet, and no lease has a last day
-- before its start (the old Lease_dates refused one), so every existing row passes.

-- ── Leases ──

-- A last day before the start means no day was lived. Only a lease the tenants backed out of
-- may have one. Which day it is, Lease_backed_out decides: each CHECK says one thing, so each
-- can be tested (and broken) on its own.
ALTER TABLE "Lease" DROP CONSTRAINT "Lease_dates";
-- IS NOT DISTINCT FROM, not =: a lease under notice has no end reason, and NULL = 'BACKED_OUT'
-- is NULL, which a CHECK accepts. That would let a NOTICE lease end before it started.
ALTER TABLE "Lease" ADD CONSTRAINT "Lease_dates" CHECK (
  "endDate" >= "startDate"
  AND (
    "moveOutDate" IS NULL
    OR "moveOutDate" >= "startDate"
    OR "endReason" IS NOT DISTINCT FROM 'BACKED_OUT'
  )
);

-- Backed out means exactly the day before the start: no rent is owed, and every rent invoice is
-- credited in full. IS DISTINCT FROM, not <>, so a lease with no end reason (NULL) passes.
ALTER TABLE "Lease" ADD CONSTRAINT "Lease_backed_out" CHECK (
  "endReason" IS DISTINCT FROM 'BACKED_OUT' OR "moveOutDate" = "startDate" - 1
);

-- ── The deposit ledger ──

-- The sign CHECK lists only the types that add money; RELEASE isn't one, so it's already
-- refused as a positive row. A release says why: the deposit change's reason.
ALTER TABLE "DepositTransaction" DROP CONSTRAINT "DepositTransaction_links";
ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_links" CHECK (
  ("type" NOT IN ('COLLECTION', 'REVERSAL', 'DEDUCTION', 'DEDUCTION_REVERSAL', 'CREDIT_RETURN')
    OR "paymentId" IS NOT NULL)
  AND ("type" NOT IN ('REVERSAL', 'DEDUCTION_REVERSAL', 'REFUND_REVERSAL', 'CREDIT_RETURN', 'RELEASE')
    OR "reason" IS NOT NULL)
  AND ("type" = 'REFUND') = ("number" IS NOT NULL)
  AND ("type" = 'REFUND') = ("requestId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("payeeTenantId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("refundMethod" IS NOT NULL)
  AND ("type" = 'REFUND_REVERSAL') = ("reversesId" IS NOT NULL)
  AND "type" <> 'RENT_ADJUSTMENT'
);

-- ── The credit ledger ──

-- DEPOSIT_RELEASE adds credit, so it joins the positive list (anything not listed must be
-- negative).
ALTER TABLE "CreditTransaction" DROP CONSTRAINT "CreditTransaction_sign";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_sign" CHECK (
  ("type" IN ('OVERPAYMENT', 'CREDIT_NOTE', 'TRANSFER_IN', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN', 'DEPOSIT_RELEASE')
    AND "amountPaise" > 0)
  OR ("type" NOT IN ('OVERPAYMENT', 'CREDIT_NOTE', 'TRANSFER_IN', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN', 'DEPOSIT_RELEASE')
    AND "amountPaise" < 0)
);

-- As before, and a release says why.
ALTER TABLE "CreditTransaction" DROP CONSTRAINT "CreditTransaction_links";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_links" CHECK (
  ("type" <> 'CREDIT_NOTE' OR ("invoiceId" IS NOT NULL AND "reason" IS NOT NULL))
  AND ("type" IN ('CREDIT_NOTE', 'REFUND')) = ("number" IS NOT NULL)
  AND ("type" NOT IN ('OVERPAYMENT', 'APPLIED', 'REVERSAL', 'APPLIED_REVERSAL', 'SETTLEMENT_RETURN')
    OR "paymentId" IS NOT NULL)
  AND ("type" NOT IN ('REVERSAL', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN', 'DEPOSIT_RELEASE')
    OR "reason" IS NOT NULL)
  AND ("type" = 'REFUND') = ("requestId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("payeeTenantId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("refundMethod" IS NOT NULL)
  AND ("type" = 'REFUND_REVERSAL') = ("reversesId" IS NOT NULL)
);
