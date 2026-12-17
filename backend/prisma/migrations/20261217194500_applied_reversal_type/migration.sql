-- Credit given back when the CREDIT payment that used it is reversed (piece 25a).
-- A type of its own rather than a REVERSAL that may be + or −: a CHECK sees one row, so it
-- couldn't tell a reversal written with the wrong sign from a right one.
--
-- Alone in this migration on purpose. Postgres won't use a new enum value in the transaction
-- that added it, Prisma runs each migration file as one transaction, and the next file's
-- CHECK names this value.
ALTER TYPE "CreditTransactionType" ADD VALUE 'APPLIED_REVERSAL';
