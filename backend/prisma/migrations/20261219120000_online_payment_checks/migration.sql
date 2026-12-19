-- The rules for online payments (piece 30a), before anything can create one. No enum value is
-- added, so one file is enough. Each CHECK says one thing, so each can be tested (and broken)
-- on its own. "method" and "status" are never null and the rest is tested with IS NULL, so no
-- condition can come out as NULL, which a CHECK would accept.

-- Why a capture Razorpay reported doesn't match this payment (amount, currency or order).
-- Piece 31 writes it and the Owner reads it. Null on every existing row.
ALTER TABLE "Payment" ADD COLUMN "captureProblem" TEXT;

-- An online payment can always be looked up at Razorpay, and we know who is paying. Only an
-- online payment has an order id.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_order" CHECK (
  ("method" = 'RAZORPAY') = ("razorpayOrderId" IS NOT NULL)
  AND ("method" <> 'RAZORPAY' OR "paidByTenantId" IS NOT NULL)
);

-- Only an online payment waits or fails: every other method is recorded once the money is
-- there. Until it succeeds it has paid nothing and has no receipt.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_unfinished" CHECK (
  "status" NOT IN ('PENDING', 'FAILED')
  OR (
    "method" = 'RAZORPAY'
    AND "appliedPaise" = 0
    AND "receiptNumber" IS NULL
    AND "paidOn" IS NULL
    AND "paidAt" IS NULL
  )
);

-- Razorpay's payment id is the proof that money was captured: there exactly when an online
-- payment has succeeded (or was refunded after that), together with the receipt number and the
-- exact moment.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_captured" CHECK (
  ("method" = 'RAZORPAY' AND "status" IN ('SUCCEEDED', 'REFUNDED')) = ("razorpayPaymentId" IS NOT NULL)
  AND ("razorpayPaymentId" IS NULL OR ("receiptNumber" IS NOT NULL AND "paidAt" IS NOT NULL))
);

-- The two ways to undo a payment. Online money really arrived, so it's sent back (REFUNDED). An
-- entry the Owner or the app made is struck out (REVERSED).
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_ending" CHECK (
  ("status" <> 'REFUNDED' OR "method" = 'RAZORPAY')
  AND ("status" <> 'REVERSED' OR "method" <> 'RAZORPAY')
);

-- A payment whose capture didn't match stays FAILED: not PENDING, which would reserve the
-- invoice for ever, and never SUCCEEDED, whichever path tries again. (FAILED is online only, by
-- Payment_unfinished.)
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_capture_problem" CHECK (
  "captureProblem" IS NULL OR "status" = 'FAILED'
);
