-- A lease can be renewed once, but a CANCELLED renewal draft doesn't count (piece 16).
-- Replaces the plain unique index Prisma made for @unique, which counted cancelled drafts too.
-- Prisma ignores partial indexes it didn't create, so the schema declares no index here.
DROP INDEX "Lease_previousLeaseId_key";
CREATE UNIQUE INDEX "Lease_one_renewal_per_lease" ON "Lease"("previousLeaseId")
  WHERE "status" <> 'CANCELLED';
