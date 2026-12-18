-- Backing out before the start, and lowering a deposit (piece 28a).
--
-- BACKED_OUT: a lease that ends before any day was lived (§6 item 21). Its last day is the day
-- before it started, which Lease_dates allows only for this reason (next migration).
--
-- RELEASE and DEPOSIT_RELEASE are the two halves of lowering a deposit below what it holds
-- (§6 item 17): the excess leaves the deposit and becomes the lease's credit.
--
-- Alone in this migration on purpose. Postgres won't use a new enum value in the transaction
-- that added it, Prisma runs each migration file as one transaction, and the next file's
-- CHECKs name these values.
ALTER TYPE "LeaseEndReason" ADD VALUE 'BACKED_OUT';
ALTER TYPE "DepositTransactionType" ADD VALUE 'RELEASE';
ALTER TYPE "CreditTransactionType" ADD VALUE 'DEPOSIT_RELEASE';
