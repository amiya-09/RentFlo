import { describe, expect, it } from 'vitest';
import { checkNoPendingPayment, type StoppingAction } from './payments.pending.js';

// The refusal's words (piece 30b). That each action makes the check is in its route tests:
// leases.end, leases.backOut, leases.renew.activate and leases.depositAmount.

function invoice(...payments: [name: string, amountPaise: number][]) {
  return {
    number: 'INV-2026-000001',
    payments: payments.map(([name, amountPaise]) => ({ amountPaise, paidBy: { user: { name } } })),
  };
}

// What the check throws, or undefined when it lets the action go on.
function refusal(stopped: Parameters<typeof checkNoPendingPayment>[0], action: StoppingAction) {
  try {
    checkNoPendingPayment(stopped, action);
    return undefined;
  } catch (err) {
    return err;
  }
}

describe('checkNoPendingPayment', () => {
  it('lets the action go on with no invoice to stop, or nobody paying it', () => {
    expect(refusal(null, 'End the lease')).toBeUndefined();
    expect(refusal(invoice(), 'End the lease')).toBeUndefined();
  });

  it('names the payer, the amount and the invoice, and says what to do', () => {
    expect(refusal(invoice(['Priya Sharma', 1_000_000]), 'Back out')).toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_IN_PROGRESS',
      message:
        "Priya Sharma's online payment of ₹10,000 on INV-2026-000001 is in progress. Back out once it has finished.",
      details: undefined, // about the whole form, not one field
    });
  });

  it('names every payer when several are paying', () => {
    const stopped = invoice(['Priya Sharma', 1_000_000], ['Rahul Verma', 500_050], ['Arjun', 100]);
    expect(refusal(stopped, 'Change the deposit')).toMatchObject({
      message:
        'Online payments are in progress on INV-2026-000001: ₹10,000 by Priya Sharma, ₹5,000.50 by Rahul Verma and ₹1 by Arjun. Change the deposit once they have finished.',
    });
  });
});
