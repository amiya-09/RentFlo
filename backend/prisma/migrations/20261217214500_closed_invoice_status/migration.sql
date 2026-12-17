-- CLOSED: a deposit invoice that was still unpaid, or part-paid, when its lease ended (piece
-- 26a). What was paid stays paid; the rest is no longer owed. VOID doesn't fit: it means "as if
-- never issued", and can't have money on it.
--
-- Alone in this migration on purpose. Postgres won't use a new enum value in the transaction
-- that added it, Prisma runs each migration file as one transaction, and the next file's
-- CHECK names this value.
ALTER TYPE "InvoiceStatus" ADD VALUE 'CLOSED';
