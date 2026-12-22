-- Refunds sent back through Razorpay (piece 38a).
--
-- RAZORPAY as a way to pay a refund, and REFUND_RETURN: a Razorpay refund of the deposit that
-- failed after the deposit was SETTLED puts the money onto the lease's credit, never back into
-- a finished settlement. Three audit actions follow a Razorpay refund through its states.
--
-- Alone in this migration on purpose. Postgres won't use a new enum value in the transaction
-- that added it, Prisma runs each migration file as one transaction, and the next file's
-- CHECKs name these values.
ALTER TYPE "OutgoingPaymentMethod" ADD VALUE 'RAZORPAY';
ALTER TYPE "CreditTransactionType" ADD VALUE 'REFUND_RETURN';
ALTER TYPE "AuditAction" ADD VALUE 'RAZORPAY_REFUND_REQUESTED';
ALTER TYPE "AuditAction" ADD VALUE 'RAZORPAY_REFUND_PROCESSED';
ALTER TYPE "AuditAction" ADD VALUE 'RAZORPAY_REFUND_FAILED';

-- A new type, not a new value: usable in the next file's table at once.
CREATE TYPE "RazorpayRefundState" AS ENUM ('REQUESTED', 'PENDING', 'PROCESSED', 'FAILED');
