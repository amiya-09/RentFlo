-- Credit notes get their own gapless number, "CN-2026-000001" (piece 24a). Null on every
-- other type of credit row; a unique index allows any number of nulls.
ALTER TABLE "CreditTransaction" ADD COLUMN "number" TEXT;
CREATE UNIQUE INDEX "CreditTransaction_number_key" ON "CreditTransaction"("number");

-- What a credit row must be linked to. Only the rules that are certain:
--   a credit note has its number, its invoice and its reason;
--   only a credit note has a number;
--   an application points at the CREDIT payment it made.
-- Deliberately not "only a credit note has an invoiceId": later types (pieces 25-27) may
-- want to name an invoice too.
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_links" CHECK (
  ("type" <> 'CREDIT_NOTE'
    OR ("number" IS NOT NULL AND "invoiceId" IS NOT NULL AND "reason" IS NOT NULL))
  AND ("number" IS NULL OR "type" = 'CREDIT_NOTE')
  AND ("type" <> 'APPLIED' OR "paymentId" IS NOT NULL)
);
