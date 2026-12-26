import { describe, expect, it } from 'vitest';
import { anInvoice, anInvoiceDetail } from '@/test/fixtures';
import { chargeSchema, MAX_CHARGE_LINES, totalOf, typedTotal } from './chargeValues';
import { creditNoteSchema } from './creditNote';
import {
  chargedText,
  creditNotedText,
  creditNoteEffect,
  creditText,
  generatedText,
  invoiceFor,
  splitOver,
} from './invoiceText';
import { rentMonths } from './rentMonths';

const messages = (result: { error?: { issues: { message: string }[] } }) =>
  result.error?.issues.map((issue) => issue.message) ?? [];

describe('splitOver', () => {
  it.each([
    [1_000, 1_000, 0], // part of it
    [5_000, 5_000, 0], // exactly all of it
    [5_001, 5_000, 1], // one paisa over
  ])('%i paise on an invoice that can take 5000', (paise, onInvoicePaise, restPaise) => {
    expect(splitOver({ availablePaise: 5_000 }, paise)).toEqual({ onInvoicePaise, restPaise });
  });
});

describe('creditNoteEffect', () => {
  const invoice = { number: 'INV-1', balancePaise: 500_000, availablePaise: 500_000 };

  it('says what stays owed, what is paid off, and what becomes credit', () => {
    expect(creditNoteEffect(invoice, 200_000)).toBe('Takes ₹2,000 off INV-1, leaving ₹3,000 owed.');
    expect(creditNoteEffect(invoice, 500_000)).toBe("Pays off what's owed on INV-1.");
    expect(creditNoteEffect(invoice, 600_050)).toBe(
      "Pays off what's owed on INV-1. ₹1,000.50 becomes credit on the lease, which pays its other unpaid invoices first.",
    );
  });

  it('money being paid online right now is left alone', () => {
    expect(creditNoteEffect({ ...invoice, availablePaise: 100_000 }, 150_000)).toBe(
      'Takes ₹1,000 off INV-1, leaving ₹4,000 owed. ₹500 becomes credit on the lease, which pays its other unpaid invoices first.',
    );
  });

  it('on a paid invoice all of it becomes credit', () => {
    expect(creditNoteEffect({ ...invoice, balancePaise: 0, availablePaise: 0 }, 100)).toBe(
      '₹1 becomes credit on the lease, which pays its other unpaid invoices first.',
    );
  });
});

describe('texts from the answers', () => {
  it('creditText names each invoice paid, the deposit and what is left', () => {
    expect(creditText({ applied: [], balancePaise: 0, sweptPaise: 0 })).toEqual([]);
    expect(
      creditText({
        applied: [
          { invoiceId: 'a', number: 'INV-1', paymentId: 'p', amountPaise: 100_000 },
          { invoiceId: 'b', number: 'INV-2', paymentId: 'q', amountPaise: 50_000 },
        ],
        sweptPaise: 20_000,
        balancePaise: 700,
      }),
    ).toEqual([
      'Credit paid ₹1,000 of INV-1 and ₹500 of INV-2.',
      '₹200 of credit joined the deposit.',
      'The lease now has ₹7 of credit.',
    ]);
  });

  it('a generated month: new, paid by credit, or there already', () => {
    const invoice = anInvoiceDetail();
    expect(generatedText({ invoice, created: true, warnings: [] })).toBe(
      'Billed ₹15,000 of rent for December 2026.',
    );
    expect(
      generatedText({ invoice: { ...invoice, paidPaise: 50_000 }, created: true, warnings: [] }),
    ).toBe('Billed ₹15,000 of rent for December 2026. Credit on the lease paid ₹500 of it.');
    expect(generatedText({ invoice, created: false, warnings: [] })).toBe(
      'December 2026 had its rent invoice already, so nothing new was billed. This is it.',
    );
  });

  it('a charge and a credit note', () => {
    expect(chargedText(anInvoiceDetail({ totalPaise: 120_000 }))).toBe(
      'Raised a charge of ₹1,200.',
    );
    expect(
      creditNotedText({
        creditNote: { id: 'n', number: 'CN-2026-000001', amountPaise: 30_000 },
        invoice: anInvoiceDetail(),
        credit: { applied: [], balancePaise: 30_000, sweptPaise: 0 },
      }),
    ).toBe(
      'Issued credit note CN-2026-000001 of ₹300 on INV-2026-000001. The lease now has ₹300 of credit.',
    );
  });

  it('invoiceFor names the month of rent only', () => {
    expect(invoiceFor(anInvoice())).toBe('Rent, December 2026');
    expect(invoiceFor(anInvoice({ type: 'CHARGE', periodStart: null }))).toBe('Charge');
  });
});

describe('creditNoteSchema', () => {
  const parse = (amountPaise: string) =>
    creditNoteSchema(150_000).safeParse({ amountPaise, reason: ' Overcharged ' });

  it('takes up to what can be credited, in whole paise', () => {
    expect(parse('1,500').data).toEqual({ amountPaise: 150_000, reason: 'Overcharged' });
    expect(parse('0.01').data?.amountPaise).toBe(1);
  });

  it('refuses one paisa more, and nothing', () => {
    expect(messages(parse('1500.01'))).toEqual(['At most ₹1,500 can be credited on this invoice.']);
    expect(messages(parse('0'))).toEqual(['Enter an amount above ₹0.']);
  });
});

describe('charge lines', () => {
  const line = (amountPaise: string, description = 'Paint') => ({
    kind: 'OTHER',
    description,
    amountPaise,
  });

  it('turns rupees into paise, line by line', () => {
    expect(chargeSchema.parse({ lines: [line('1,200.50'), line('0.05')] }).lines).toMatchObject([
      { amountPaise: 120_050 },
      { amountPaise: 5 },
    ]);
  });

  it('each line can be the most, but not two of them together', () => {
    const most = '2,14,74,836.47';
    expect(chargeSchema.safeParse({ lines: [line(most)] }).success).toBe(true);
    expect(messages(chargeSchema.safeParse({ lines: [line(most), line('0.01')] }))).toEqual([
      'The lines add up to more than ₹2,14,74,836.47, the most for one invoice.',
    ]);
  });

  it('needs 1 to 20 lines, each saying what it is for', () => {
    const lines = Array.from({ length: MAX_CHARGE_LINES }, () => line('1'));
    expect(chargeSchema.safeParse({ lines }).success).toBe(true);
    expect(messages(chargeSchema.safeParse({ lines: [...lines, line('1')] }))).toEqual([
      'At most 20 lines.',
    ]);
    expect(messages(chargeSchema.safeParse({ lines: [] }))).toEqual(['Add at least one line.']);
    expect(messages(chargeSchema.safeParse({ lines: [line('1', '  ')] }))).toEqual([
      'Say what it is for.',
    ]);
    expect(messages(chargeSchema.safeParse({ lines: [line('0')] }))).toEqual([
      'Enter an amount above ₹0.',
    ]);
  });

  it('adds up what is typed so far, counting what is not an amount yet as nothing', () => {
    expect(totalOf([{ amountPaise: 10 }, { amountPaise: 20 }])).toBe(30);
    expect(
      typedTotal([{ amountPaise: '0.10' }, { amountPaise: '0.20' }, { amountPaise: 'abc' }, {}]),
    ).toBe(30);
  });
});

describe('rentMonths', () => {
  const months = (startDate: string, moveOutDate: string | null, today: string) =>
    rentMonths({ startDate, moveOutDate }, today, []).map(({ month }) => month);

  it('runs from the first month to the current one', () => {
    expect(months('2026-10-15', null, '2026-12-01')).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(months('2026-12-26', null, '2026-12-26')).toEqual(['2026-12']);
    expect(months('2027-01-01', null, '2026-12-31')).toEqual([]);
  });

  it('stops at the month of the last day, but never goes past today', () => {
    expect(months('2026-10-15', '2026-11-01', '2027-02-10')).toEqual(['2026-10', '2026-11']);
    expect(months('2026-12-01', '2027-03-31', '2026-12-26')).toEqual(['2026-12']);
  });

  it('puts each month next to its invoice, a void one too', () => {
    const billed = anInvoice({ periodStart: '2026-10-15', status: 'PAID' });
    const waived = anInvoice({ id: 'v', periodStart: '2026-11-01', status: 'VOID' });
    expect(
      rentMonths({ startDate: '2026-10-15', moveOutDate: null }, '2026-12-26', [waived, billed]),
    ).toEqual([
      { month: '2026-10', invoice: billed },
      { month: '2026-11', invoice: waived },
      { month: '2026-12', invoice: null },
    ]);
  });
});
