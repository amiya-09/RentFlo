import { describe, expect, it } from 'vitest';
import type { DepositChange } from '@/api/leases';
import { aLeaseDetail, anEndedLease, aPendingDepositPayment } from '@/test/fixtures';
import { depositChangeSchema, depositChangeText } from './depositChange';
import { aboutTheirLease, checkedText, depositChangedText, endedText } from './leaseText';

const deposit = (balancePaise: number, status: 'PENDING' | 'HELD' = 'HELD', credit = 0) => {
  const lease = aLeaseDetail();
  return {
    creditBalancePaise: credit,
    deposit: lease.deposit && { ...lease.deposit, balancePaise, status },
  };
};

describe('what a deposit change will do, before it is sent', () => {
  it('bills the new amount less what is held, not less the old amount', () => {
    // ₹30,000 agreed, ₹20,000 held, now ₹40,000.
    expect(depositChangeText(deposit(2_000_000, 'PENDING'), 4_000_000)).toBe(
      'Bills ₹20,000 on a new deposit invoice. The current deposit invoice stops being collected.',
    );
    expect(depositChangeText(deposit(3_000_000, 'HELD', 50_000), 4_000_000)).toBe(
      "Bills ₹10,000 on a new deposit invoice. The lease's credit (₹500) pays towards it first.",
    );
  });

  it('moves what is held above the new amount to credit', () => {
    expect(depositChangeText(deposit(3_000_000), 0)).toMatch(
      /^Moves ₹30,000 from the deposit to the lease's credit/,
    );
  });

  it('a lower amount can still bill, when less than that is held', () => {
    expect(depositChangeText(deposit(500_000, 'PENDING'), 2_000_000)).toMatch(/^Bills ₹15,000 /);
  });

  it('exactly what is held bills nothing; a lease with no deposit holds nothing', () => {
    expect(depositChangeText(deposit(2_000_000, 'PENDING'), 2_000_000)).toMatch(
      /^The deposit holds exactly that already/,
    );
    expect(depositChangeText({ deposit: null, creditBalancePaise: 0 }, 100_000)).toBe(
      'Bills ₹1,000 on a new deposit invoice.',
    );
  });

  it('refuses the amount it already is, allows ₹0, and asks why', () => {
    const schema = depositChangeSchema(3_000_000);
    const messages = (depositPaise: string, reason = 'Agreed') =>
      schema.safeParse({ depositPaise, reason }).error?.issues.map((issue) => issue.message);
    expect(messages('30,000')).toEqual(['The deposit is already ₹30,000.']);
    expect(messages('0')).toBeUndefined();
    expect(messages('')).toEqual(['Enter an amount.']);
    expect(messages('40000', '  ')).toEqual(['Say why.']);
  });
});

describe('what a deposit change did', () => {
  const change: DepositChange = {
    fromPaise: 3_000_000,
    toPaise: 4_000_000,
    heldPaise: 2_000_000,
    stoppedInvoice: null,
    newInvoice: null,
    releasedPaise: 0,
    creditApplied: [],
  };

  it('names the closed invoice and the new one', () => {
    const text = depositChangedText({
      ...change,
      stoppedInvoice: {
        id: 'f1',
        number: 'INV-1',
        status: 'CLOSED',
        paidPaise: 2_000_000,
        unpaidPaise: 1_000_000,
      },
      newInvoice: { id: 'f2', number: 'INV-2', amountPaise: 2_000_000 },
    });
    expect(text).toBe(
      'Changed the deposit from ₹30,000 to ₹40,000. Closed INV-1: its unpaid ₹10,000 is no longer collected. Billed ₹20,000 on INV-2.',
    );
  });

  it('says where released money went', () => {
    const text = depositChangedText({
      ...change,
      toPaise: 1_000_000,
      releasedPaise: 1_000_000,
      creditApplied: [
        { invoiceId: 'a', number: 'INV-3', paymentId: 'p1', amountPaise: 300_000 },
        { invoiceId: 'b', number: 'INV-4', paymentId: 'p2', amountPaise: 200_000 },
      ],
    });
    expect(text).toBe(
      "Changed the deposit from ₹30,000 to ₹10,000. Moved ₹10,000 from the deposit to the lease's credit. Credit paid ₹5,000 of INV-3 and INV-4.",
    );
  });
});

describe('what ending did', () => {
  it('adds up the documents and says what is left to do', () => {
    const note = { invoiceId: 'f1', reason: 'Unused days' };
    const text = endedText(
      anEndedLease({
        moveOut: {
          creditNotes: [
            { id: 'n1', number: 'CN-1', amountPaise: 300_000, ...note },
            { id: 'n2', number: 'CN-2', amountPaise: 50_000, ...note },
          ],
          invoices: [{ id: 'f3', type: 'CHARGE', month: '2026-12', amountPaise: 241_935 }],
          closedInvoice: { id: 'f2', number: 'INV-2', unpaidPaise: 1_000_000 },
          sweptPaise: 20_000,
        },
      }),
    );
    expect(text).toBe(
      'Ended the lease, with 20 Dec 2026 as its last day. Credited ₹3,500 of rent (CN-1 and CN-2). Billed ₹2,419.35 more. Closed INV-2: its unpaid ₹10,000 is no longer collected. Moved ₹200 of credit into the deposit. The deposit, ₹30,000, is now to be settled.',
    );
  });

  it('says no more than that when nothing had to be written', () => {
    const { lease } = anEndedLease();
    expect(endedText(anEndedLease({ lease: { ...lease, deposit: null } }))).toBe(
      'Ended the lease, with 20 Dec 2026 as its last day.',
    );
  });
});

it('a payment that failed gives the reason Razorpay gave', () => {
  const payment = aPendingDepositPayment({ failureReason: 'Card declined' });
  expect(checkedText({ payment, outcome: 'NOT_PAID', releasableAt: null }, null)).toMatch(
    /no longer in the way\. Reason: Card declined$/,
  );
});

it.each([
  ['PAID', 'has arrived.'],
  ['NOT_PAID', "wasn't made, so it's no longer in the way."],
  ['CAPTURE_PROBLEM', "reached Razorpay but couldn't be recorded: Invoice is void"],
] as const)('a checked payment: %s', (outcome, text) => {
  const payment = aPendingDepositPayment({ captureProblem: 'Invoice is void' });
  expect(checkedText({ payment, outcome, releasableAt: null }, null)).toBe(
    `Priya Sharma's payment of ₹10,000 on INV-2026-000002 ${text}`,
  );
});

describe('aboutTheirLease', () => {
  const warning = (code: 'UNBILLED_MONTHS' | 'BACKDATED_START') => ({ code, message: code });

  it('a renewal: unbilled months are the ended lease`s, a backdated start its own', () => {
    expect(
      aboutTheirLease([warning('UNBILLED_MONTHS'), warning('BACKDATED_START')], 'old'),
    ).toEqual([{ ...warning('UNBILLED_MONTHS'), leaseId: 'old' }, warning('BACKDATED_START')]);
  });

  it('nothing changes on an ordinary lease', () => {
    const warnings = [warning('UNBILLED_MONTHS')];
    expect(aboutTheirLease(warnings, undefined)).toEqual(warnings);
  });
});
