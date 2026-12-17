-- Move-out (piece 26a): what must be true of an ended lease, a closed deposit invoice and a
-- settled deposit, whatever the service does.
ALTER TABLE "Invoice" ADD COLUMN "closedAt" TIMESTAMP(3);

-- CLOSED exactly when closedAt is set, and only on a deposit invoice: rent and charges stay
-- owed after the lease ends.
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_closed" CHECK (
  ("status" = 'CLOSED') = ("closedAt" IS NOT NULL)
  AND ("status" <> 'CLOSED' OR "type" = 'DEPOSIT')
);

-- A lease has a last day exactly when it's under notice or over. Without one, rent would be
-- billed forever; with one on an ACTIVE lease, billing would stop without anyone having said so.
ALTER TABLE "Lease" ADD CONSTRAINT "Lease_move_out" CHECK (
  ("status" IN ('NOTICE', 'ENDED')) = ("moveOutDate" IS NOT NULL)
);

-- An ended lease, and only an ended one, says when that was recorded and why.
ALTER TABLE "Lease" ADD CONSTRAINT "Lease_ended" CHECK (
  ("status" = 'ENDED') = ("endedAt" IS NOT NULL)
  AND ("status" = 'ENDED') = ("endReason" IS NOT NULL)
);

-- SETTLED is final, so it says when, and no money may be left in it.
ALTER TABLE "Deposit" ADD CONSTRAINT "Deposit_settled" CHECK (
  ("status" = 'SETTLED') = ("settledAt" IS NOT NULL)
  AND ("status" <> 'SETTLED' OR "balancePaise" = 0)
);
