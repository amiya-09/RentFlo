import type { DepositStatus } from '../../../generated/prisma/enums.js';
import { AppError } from '../../lib/AppError.js';

// Deductions, settling and undoing a deduction all need a deposit being settled: the lease has
// ended, and the deposit isn't finished yet. `refusal` ends the message for a SETTLED one:
// "This deposit is SETTLED, so <refusal>."
export function assertInSettlement(status: DepositStatus, refusal: string): void {
  if (status === 'IN_SETTLEMENT') {
    return;
  }
  throw new AppError(
    409,
    status === 'SETTLED'
      ? `This deposit is SETTLED, so ${refusal}.`
      : `This lease hasn't ended, so its deposit isn't being settled yet (it's ${status}).`,
    'INVALID_STATUS',
  );
}
