import type { DepositStatus, PaymentMethod } from '../../../generated/prisma/enums.js';

// The payment rules as pure values and functions (no database). ARCHITECTURE §2.7, §3.3, §3.4.

// Money the Owner received outside the app and enters by hand.
export type OfflineMethod = Extract<PaymentMethod, 'CASH' | 'UPI_DIRECT' | 'BANK_TRANSFER'>;
export const OFFLINE_METHODS = [
  'CASH',
  'UPI_DIRECT',
  'BANK_TRANSFER',
] as const satisfies readonly OfflineMethod[];

// Entries that move money between our own ledgers: nothing arrived, so no receipt, and
// "money received" leaves them out.
export const INTERNAL_METHODS = [
  'CREDIT',
  'DEPOSIT_ADJUSTMENT',
] as const satisfies readonly PaymentMethod[];

// A deposit being collected is HELD only once all of it is in: ₹20,000 of ₹60,000 stays
// PENDING. `requiredPaise` is the lease's depositPaise.
export function depositStatusFor(
  balancePaise: number,
  requiredPaise: number,
): Extract<DepositStatus, 'PENDING' | 'HELD'> {
  return balancePaise >= requiredPaise ? 'HELD' : 'PENDING';
}
