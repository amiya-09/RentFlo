-- Refunds get a number and a request id, and a reversed refund names the one it undoes (piece
-- 27a). Nothing writes deductions or refunds yet, so there are no rows to fill in.
ALTER TABLE "DepositTransaction" ADD COLUMN "number" TEXT,
ADD COLUMN "requestId" UUID,
ADD COLUMN "reversesId" UUID;

ALTER TABLE "CreditTransaction" ADD COLUMN "requestId" UUID,
ADD COLUMN "reversesId" UUID;

CREATE UNIQUE INDEX "DepositTransaction_number_key" ON "DepositTransaction"("number");
CREATE UNIQUE INDEX "DepositTransaction_requestId_key" ON "DepositTransaction"("requestId");
CREATE UNIQUE INDEX "CreditTransaction_requestId_key" ON "CreditTransaction"("requestId");

-- Unique, so a refund can be reversed only once.
CREATE UNIQUE INDEX "DepositTransaction_reversesId_key" ON "DepositTransaction"("reversesId");
CREATE UNIQUE INDEX "CreditTransaction_reversesId_key" ON "CreditTransaction"("reversesId");

ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "DepositTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "CreditTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── The deposit ledger ──

ALTER TABLE "DepositTransaction" DROP CONSTRAINT "DepositTransaction_sign";
ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_sign" CHECK (
  ("type" IN ('COLLECTION', 'TRANSFER_IN', 'CREDIT_TRANSFER', 'DEDUCTION_REVERSAL', 'REFUND_REVERSAL')
    AND "amountPaise" > 0)
  OR ("type" NOT IN ('COLLECTION', 'TRANSFER_IN', 'CREDIT_TRANSFER', 'DEDUCTION_REVERSAL', 'REFUND_REVERSAL')
    AND "amountPaise" < 0)
);

-- In order:
-- - a row made by a payment, or by undoing one, names that payment;
-- - whatever undoes something says why;
-- - a refund, and only a refund, has a number, a request id, a recipient and a method;
-- - a reversed refund, and only that, names the refund it undoes;
-- - RENT_ADJUSTMENT is retired: a DEDUCTION pays any invoice. Postgres can't simply drop an
--   enum value, so the type stays and no row may use it.
ALTER TABLE "DepositTransaction" DROP CONSTRAINT "DepositTransaction_links";
ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_links" CHECK (
  ("type" NOT IN ('COLLECTION', 'REVERSAL', 'DEDUCTION', 'DEDUCTION_REVERSAL', 'CREDIT_RETURN')
    OR "paymentId" IS NOT NULL)
  AND ("type" NOT IN ('REVERSAL', 'DEDUCTION_REVERSAL', 'REFUND_REVERSAL', 'CREDIT_RETURN')
    OR "reason" IS NOT NULL)
  AND ("type" = 'REFUND') = ("number" IS NOT NULL)
  AND ("type" = 'REFUND') = ("requestId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("payeeTenantId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("refundMethod" IS NOT NULL)
  AND ("type" = 'REFUND_REVERSAL') = ("reversesId" IS NOT NULL)
  AND "type" <> 'RENT_ADJUSTMENT'
);

-- ── The credit ledger ──

ALTER TABLE "CreditTransaction" DROP CONSTRAINT "CreditTransaction_sign";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_sign" CHECK (
  ("type" IN ('OVERPAYMENT', 'CREDIT_NOTE', 'TRANSFER_IN', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN')
    AND "amountPaise" > 0)
  OR ("type" NOT IN ('OVERPAYMENT', 'CREDIT_NOTE', 'TRANSFER_IN', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN')
    AND "amountPaise" < 0)
);

-- As before, plus refunds (the same rules as the deposit's) and the returned sweep.
ALTER TABLE "CreditTransaction" DROP CONSTRAINT "CreditTransaction_links";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_links" CHECK (
  ("type" <> 'CREDIT_NOTE' OR ("invoiceId" IS NOT NULL AND "reason" IS NOT NULL))
  AND ("type" IN ('CREDIT_NOTE', 'REFUND')) = ("number" IS NOT NULL)
  AND ("type" NOT IN ('OVERPAYMENT', 'APPLIED', 'REVERSAL', 'APPLIED_REVERSAL', 'SETTLEMENT_RETURN')
    OR "paymentId" IS NOT NULL)
  AND ("type" NOT IN ('REVERSAL', 'APPLIED_REVERSAL', 'REFUND_REVERSAL', 'SETTLEMENT_RETURN')
    OR "reason" IS NOT NULL)
  AND ("type" = 'REFUND') = ("requestId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("payeeTenantId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("refundMethod" IS NOT NULL)
  AND ("type" = 'REFUND_REVERSAL') = ("reversesId" IS NOT NULL)
);
