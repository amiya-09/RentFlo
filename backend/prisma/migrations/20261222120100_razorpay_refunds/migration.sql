-- Where each refund sent through Razorpay stands (piece 38a), and the rules for the new values.
-- No existing row uses RAZORPAY, REFUND_RETURN or REFUNDED (the pre-check counts the last), so
-- every existing row passes.

-- ── The table ──

CREATE TABLE "RazorpayRefund" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "razorpayPaymentId" TEXT NOT NULL,
    "depositTransactionId" UUID,
    "creditTransactionId" UUID,
    "returnCreditTransactionId" UUID,
    "amountPaise" INTEGER NOT NULL,
    "state" "RazorpayRefundState" NOT NULL DEFAULT 'REQUESTED',
    "razorpayRefundId" TEXT,
    "failureReason" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),

    CONSTRAINT "RazorpayRefund_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RazorpayRefund_depositTransactionId_key" ON "RazorpayRefund"("depositTransactionId");
CREATE UNIQUE INDEX "RazorpayRefund_creditTransactionId_key" ON "RazorpayRefund"("creditTransactionId");
CREATE UNIQUE INDEX "RazorpayRefund_returnCreditTransactionId_key" ON "RazorpayRefund"("returnCreditTransactionId");
CREATE UNIQUE INDEX "RazorpayRefund_razorpayRefundId_key" ON "RazorpayRefund"("razorpayRefundId");
CREATE INDEX "RazorpayRefund_paymentId_idx" ON "RazorpayRefund"("paymentId");
CREATE INDEX "RazorpayRefund_state_requestedAt_idx" ON "RazorpayRefund"("state", "requestedAt");

ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_depositTransactionId_fkey" FOREIGN KEY ("depositTransactionId") REFERENCES "DepositTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_creditTransactionId_fkey" FOREIGN KEY ("creditTransactionId") REFERENCES "CreditTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_returnCreditTransactionId_fkey" FOREIGN KEY ("returnCreditTransactionId") REFERENCES "CreditTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A capture problem's money was never in our books, so its refund has no ledger row, and
-- nothing in the books would stop a second one. Two clicks at once must not send it back
-- twice: one refund per payment until Razorpay says it failed.
CREATE UNIQUE INDEX "RazorpayRefund_one_capture_refund" ON "RazorpayRefund"("paymentId")
  WHERE "depositTransactionId" IS NULL AND "creditTransactionId" IS NULL AND "state" <> 'FAILED';

ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_amount" CHECK ("amountPaise" > 0);

-- A refund comes out of the deposit, or out of credit, or (a capture problem) neither. Only a
-- failed deposit refund can have gone back as credit.
ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_links" CHECK (
  num_nonnulls("depositTransactionId", "creditTransactionId") <= 1
  AND ("returnCreditTransactionId" IS NULL
    OR ("state" = 'FAILED' AND "depositTransactionId" IS NOT NULL))
);

-- Each state with what it needs. processedAt stays when a refund fails afterwards (Razorpay
-- can report "failed" after "processed"), so FAILED doesn't decide it.
ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_state" CHECK (
  ("state" = 'FAILED') = ("failedAt" IS NOT NULL)
  AND ("state" = 'FAILED') = ("failureReason" IS NOT NULL)
  AND ("state" <> 'PROCESSED' OR "processedAt" IS NOT NULL)
  AND ("state" NOT IN ('REQUESTED', 'PENDING') OR "processedAt" IS NULL)
  AND ("state" NOT IN ('PENDING', 'PROCESSED') OR "razorpayRefundId" IS NOT NULL)
);

-- ── Payments ──

-- REFUNDED is retired, as RENT_ADJUSTMENT was (27a): a Razorpay refund is a deposit or credit
-- refund, and the payment it goes through stays SUCCEEDED, its receipt valid. Postgres can't
-- drop an enum value, so a CHECK refuses it.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_not_refunded" CHECK ("status" <> 'REFUNDED');

-- ── The ledgers ──

-- A Razorpay refund's reference is its rfnd_… id, kept on RazorpayRefund. IS DISTINCT FROM, so
-- a row with no method (anything but a REFUND) passes.
ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_razorpay_refund" CHECK (
  "refundMethod" IS DISTINCT FROM 'RAZORPAY' OR "reference" IS NULL
);
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_razorpay_refund" CHECK (
  "refundMethod" IS DISTINCT FROM 'RAZORPAY' OR "reference" IS NULL
);

-- RAZORPAY pays refunds back, never an expense.
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_not_razorpay" CHECK ("paymentMethod" <> 'RAZORPAY');

-- REFUND_RETURN adds credit, so it joins the positive list (anything not listed must be
-- negative).
ALTER TABLE "CreditTransaction" DROP CONSTRAINT "CreditTransaction_sign";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_sign" CHECK (
  ("type" IN ('OVERPAYMENT', 'CREDIT_NOTE', 'TRANSFER_IN', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN', 'DEPOSIT_RELEASE', 'REFUND_RETURN')
    AND "amountPaise" > 0)
  OR ("type" NOT IN ('OVERPAYMENT', 'CREDIT_NOTE', 'TRANSFER_IN', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN', 'DEPOSIT_RELEASE', 'REFUND_RETURN')
    AND "amountPaise" < 0)
);

-- As before, and a REFUND_RETURN says why: Razorpay's words.
ALTER TABLE "CreditTransaction" DROP CONSTRAINT "CreditTransaction_links";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_links" CHECK (
  ("type" <> 'CREDIT_NOTE' OR ("invoiceId" IS NOT NULL AND "reason" IS NOT NULL))
  AND ("type" IN ('CREDIT_NOTE', 'REFUND')) = ("number" IS NOT NULL)
  AND ("type" NOT IN ('OVERPAYMENT', 'APPLIED', 'REVERSAL', 'APPLIED_REVERSAL', 'SETTLEMENT_RETURN')
    OR "paymentId" IS NOT NULL)
  AND ("type" NOT IN ('REVERSAL', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN', 'DEPOSIT_RELEASE', 'REFUND_RETURN')
    OR "reason" IS NOT NULL)
  AND ("type" = 'REFUND') = ("requestId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("payeeTenantId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("refundMethod" IS NOT NULL)
  AND ("type" = 'REFUND_REVERSAL') = ("reversesId" IS NOT NULL)
);
