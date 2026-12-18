-- Undoing a step of a deposit's settlement (piece 27a). Each gets its own type rather than a
-- positive DEDUCTION or REFUND, so the type alone decides the sign and the database can refuse
-- a row written the wrong way round (as APPLIED_REVERSAL does for credit, piece 25a).
--
-- CREDIT_RETURN and SETTLEMENT_RETURN are the two halves of undoing a sweep: credit moved into
-- the deposit at move-out goes back, because the payment it came from is being reversed.
--
-- Alone in this migration on purpose. Postgres won't use a new enum value in the transaction
-- that added it, Prisma runs each migration file as one transaction, and the next file's
-- CHECKs name these values.
ALTER TYPE "DepositTransactionType" ADD VALUE 'DEDUCTION_REVERSAL';
ALTER TYPE "DepositTransactionType" ADD VALUE 'REFUND_REVERSAL';
ALTER TYPE "DepositTransactionType" ADD VALUE 'CREDIT_RETURN';

ALTER TYPE "CreditTransactionType" ADD VALUE 'REFUND_REVERSAL';
ALTER TYPE "CreditTransactionType" ADD VALUE 'SETTLEMENT_RETURN';
