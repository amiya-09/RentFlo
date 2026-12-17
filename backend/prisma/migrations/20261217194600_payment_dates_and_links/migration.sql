-- Payments get a calendar day, a reversal moment and a request id (piece 25a).
--
-- "paidAt" is not changed: it has been nullable since the first migration. From now on it
-- means "the exact moment, when known" (online and credit payments) and stays null on
-- offline ones, where the Owner knows only the day. "paidOn" is that day, for every payment.
ALTER TABLE "Payment" ADD COLUMN "paidOn" DATE,
ADD COLUMN "requestId" UUID,
ADD COLUMN "reversedAt" TIMESTAMP(3);

-- Existing payments: the day "paidAt" was in the Owner's time zone. "paidAt" is stored
-- without a zone but holds UTC, hence the two steps. With no settings row (a database that
-- was never seeded), the column default Asia/Kolkata, as the app does.
UPDATE "Payment"
SET "paidOn" = ("paidAt" AT TIME ZONE 'UTC' AT TIME ZONE COALESCE(
  (SELECT "timezone" FROM "AppSettings" WHERE "id" = 1),
  'Asia/Kolkata'
))::date
WHERE "paidAt" IS NOT NULL;

DROP INDEX "Payment_paidAt_idx";
CREATE UNIQUE INDEX "Payment_requestId_key" ON "Payment"("requestId");
CREATE INDEX "Payment_paidOn_idx" ON "Payment"("paidOn");

-- A payment that succeeded (even if later refunded or reversed) has the day it arrived, and
-- a reversed one says when and why.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_dates" CHECK (
  ("status" IN ('PENDING', 'FAILED') OR "paidOn" IS NOT NULL)
  AND ("status" <> 'REVERSED' OR ("reversedAt" IS NOT NULL AND "reversalReason" IS NOT NULL))
);

-- VOID exactly when voidedAt is set, and never with money on it.
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_void" CHECK (
  ("status" = 'VOID') = ("voidedAt" IS NOT NULL)
  AND ("status" <> 'VOID' OR "paidPaise" = 0)
);

-- The credit ledger: the new type adds credit, and a row made by a payment names it.
-- The paymentId part is what makes the unique ("paymentId", "type") index work as "reversed
-- at most once": a unique index ignores rows whose paymentId is null.
ALTER TABLE "CreditTransaction" DROP CONSTRAINT "CreditTransaction_sign";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_sign" CHECK (
  ("type" IN ('OVERPAYMENT', 'CREDIT_NOTE', 'TRANSFER_IN', 'APPLIED_REVERSAL') AND "amountPaise" > 0)
  OR ("type" NOT IN ('OVERPAYMENT', 'CREDIT_NOTE', 'TRANSFER_IN', 'APPLIED_REVERSAL') AND "amountPaise" < 0)
);
ALTER TABLE "CreditTransaction" DROP CONSTRAINT "CreditTransaction_links";
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_links" CHECK (
  ("type" <> 'CREDIT_NOTE'
    OR ("number" IS NOT NULL AND "invoiceId" IS NOT NULL AND "reason" IS NOT NULL))
  AND ("number" IS NULL OR "type" = 'CREDIT_NOTE')
  AND ("type" NOT IN ('OVERPAYMENT', 'APPLIED', 'REVERSAL', 'APPLIED_REVERSAL')
    OR "paymentId" IS NOT NULL)
  AND ("type" NOT IN ('REVERSAL', 'APPLIED_REVERSAL') OR "reason" IS NOT NULL)
);

-- The deposit ledger, the same way. Other types (pieces 26 to 28) aren't limited yet.
ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_links" CHECK (
  ("type" NOT IN ('COLLECTION', 'REVERSAL') OR "paymentId" IS NOT NULL)
  AND ("type" <> 'REVERSAL' OR "reason" IS NOT NULL)
);
