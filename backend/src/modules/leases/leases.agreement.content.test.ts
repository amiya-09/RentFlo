import { describe, expect, it } from 'vitest';
import { drawnBy, glyphsIn, pageCount } from '../../test/pdfHelpers.js';
import {
  agreementContent,
  agreementContentSchema,
  type AgreementContent,
  type AgreementMoment,
  type AgreementRow,
  type AgreementSettings,
} from './leases.agreement.content.js';
import { renderAgreement } from './leases.agreement.draw.js';

// What an agreement says, and that the PDF says all of it.

const day = (date: string) => new Date(`${date}T00:00:00Z`);
const member = (name: string, role: 'PRIMARY' | 'CO_TENANT' = 'PRIMARY') => ({
  tenantId: name,
  role,
  tenant: { user: { name } },
});

const LEASE: AgreementRow = {
  startDate: day('2026-07-10'),
  endDate: day('2027-06-09'),
  monthlyRentPaise: 1_500_000,
  depositPaise: 3_000_000,
  noticePeriodDays: 30,
  terms: null,
  activatedAt: new Date('2026-07-01T06:00:00Z'),
  previousLease: null,
  tenants: [member('Priya Sharma')],
  flat: {
    number: '101',
    floor: {
      number: 1,
      label: null,
      building: {
        name: 'Sunrise Apartments',
        addressLine1: '12 MG Road',
        addressLine2: null,
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
      },
    },
  },
};
const SETTINGS: AgreementSettings = {
  businessName: 'Sunrise Rentals',
  businessAddress: '4 Park Street,\nPune',
  invoiceGenerationDay: 1,
  invoiceDueDay: 5,
  timezone: 'Asia/Kolkata',
};
const NOW = new Date('2026-12-26T20:00:00Z'); // already the 27th in India

function contentOf(
  lease: Partial<AgreementRow> = {},
  settings: Partial<AgreementSettings> = {},
  moment: AgreementMoment = 'ACTIVATION',
): AgreementContent {
  return agreementContent({ ...LEASE, ...lease }, { ...SETTINGS, ...settings }, moment, NOW);
}
const clause = (content: AgreementContent, heading: string) =>
  content.clauses.find((one) => one.heading === heading)?.paragraphs.join('\n') ?? null;

// Every string in the content, however deep.
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(stringsIn) : [];
}

describe('what it says', () => {
  it('the facts, from the lease', () => {
    const content = contentOf();
    expect(content.owner).toEqual({ name: 'Sunrise Rentals', address: '4 Park Street, Pune' });
    expect(Object.fromEntries(content.facts.map(({ label, value }) => [label, value]))).toEqual({
      Flat: '101, Sunrise Apartments\n12 MG Road, Pune, Maharashtra 411001',
      Floor: '1',
      Tenant: 'Priya Sharma',
      Term: '10 July 2026 to 9 June 2027',
      Rent: '₹15,000 a month',
      'Security deposit': '₹30,000',
      'Notice period': '30 days',
    });
    expect(agreementContentSchema.parse(JSON.parse(JSON.stringify(content)))).toEqual(content);
  });

  it('withdrawing before the start: no rent, and the deposit back less a charge in the terms', () => {
    const ending = 'Ending the lease';
    expect(clause(contentOf(), ending)).toContain(
      'If the Tenant withdraws before the lease starts, no rent is due and the deposit is returned, less any cancellation charge written in the further terms.',
    );
    // Nothing to return without a deposit.
    const none = clause(contentOf({ depositPaise: 0 }), ending);
    expect(none).toContain('If the Tenant withdraws before the lease starts, no rent is due.');
    expect(none).toContain('only if the further terms name one');
    expect(none).not.toContain('deposit');
  });

  it('the rest of the deposit is returned within 30 days of handing the flat back', () => {
    expect(clause(contentOf(), 'Security deposit')).toContain(
      'returns the rest within 30 days of the flat being handed back.',
    );
  });

  it('when it was prepared, in the Owner`s time zone, and what that means', () => {
    expect(contentOf().prepared).toBe(
      'Prepared on 27 December 2026, when the lease was activated.',
    );
    expect(contentOf({}, {}, 'LATER').prepared).toBe(
      'Prepared on 27 December 2026, from the records of that day. It is not the text from the day the lease was activated (1 July 2026).',
    );
    expect(contentOf({}, {}, 'DRAFT').prepared).toBe(
      'Draft of 27 December 2026. Not agreed yet: it can still change until the lease is activated.',
    );
  });

  it('several tenants owe everything together; one is not told so', () => {
    const tenants = [member('Arjun', 'CO_TENANT'), member('Meera', 'CO_TENANT'), member('Priya')];
    const parties = clause(contentOf({ tenants }), 'The parties');
    expect(parties).toContain('Priya, Arjun and Meera (“the Tenant”)');
    expect(parties).toContain('each of them alone');
    expect(clause(contentOf(), 'The parties')).not.toContain('each of them alone');
    expect(contentOf({ tenants }).signatures.map(({ name }) => name)).toEqual([
      'Sunrise Rentals',
      'Priya',
      'Arjun',
      'Meera',
      '',
      '',
    ]);
  });

  it('the rent, due and charged as the app bills it', () => {
    expect(clause(contentOf(), 'Rent')).toContain(
      'The rent is ₹15,000 a month, due on the 5th of that month. An invoice issued late or part-way through a month is due no earlier than 4 days after it is issued.',
    );
    const sameDay = contentOf({}, { invoiceGenerationDay: 1, invoiceDueDay: 1 });
    expect(clause(sameDay, 'Rent')).toContain('due on the 1st of that month');
    expect(clause(sameDay, 'Rent')).toContain('no earlier than the day it is issued');
    for (const [due, text] of [
      [2, '2nd'],
      [3, '3rd'],
      [11, '11th'],
      [12, '12th'],
      [13, '13th'],
      [21, '21st'],
      [22, '22nd'],
      [28, '28th'],
    ] as const) {
      expect(clause(contentOf({}, { invoiceDueDay: due }), 'Rent')).toContain(`the ${text} of`);
    }
  });

  it('a deposit or none, a notice period or none', () => {
    expect(clause(contentOf(), 'Security deposit')).toContain('a security deposit of ₹30,000');
    expect(clause(contentOf({ depositPaise: 0 }), 'Security deposit')).toBe(
      'No security deposit is payable.',
    );
    const notice = (noticePeriodDays: number) =>
      clause(contentOf({ noticePeriodDays }), 'Ending the lease');
    expect(notice(30)).toContain("at least 30 days' notice in writing");
    expect(notice(1)).toContain("at least 1 day's notice in writing");
    expect(notice(0)).toContain('No notice period applies');
  });

  it('a renewal says what it replaces', () => {
    const renewal = contentOf({ previousLease: { startDate: day('2025-08-10') } });
    expect(clause(renewal, 'How long it lasts')).toContain(
      'renews the one that started on 10 August 2025, and replaces it from 10 July 2026',
    );
    expect(clause(contentOf(), 'How long it lasts')).not.toContain('renews');
  });

  it("the Owner's own terms come last, line by line; without any, there's no such clause", () => {
    const content = contentOf({ terms: 'No pets.\n\n  पालतू नहीं।  ' });
    expect(content.clauses.at(-1)).toEqual({
      heading: 'Further terms',
      paragraphs: [
        'Where these further terms say something different from the clauses above, the further terms apply.',
        'No pets.',
        'पालतू नहीं।',
      ],
    });
    for (const terms of [null, '', ' \n ']) {
      expect(clause(contentOf({ terms }), 'Further terms')).toBeNull();
    }
  });
});

describe('the PDF', () => {
  it.each([
    ['English', 'Priya Sharma', 'Sunrise Rentals', 'Sunrise Apartments', false],
    ['Hindi', 'प्रिया शर्मा', 'श्री गणेश प्रॉपर्टीज़', 'सूर्योदय भवन', true],
    ['both', 'Priya (प्रिया) Sharma', 'श्री Ganesh Rentals', 'सूर्योदय Apartments', true],
  ])('in %s holds every word, with every letter', async (_what, name, business, house, hindi) => {
    const { floor } = LEASE.flat;
    const content = contentOf(
      {
        tenants: [member(name)],
        flat: { number: '101', floor: { ...floor, building: { ...floor.building, name: house } } },
      },
      { businessName: business },
    );
    const { result: pdf, texts } = await drawnBy(() => renderAgreement(content, { draft: false }));
    // Hindi is drawn line by line, so spaces at the breaks are left out of the comparison.
    const drawn = texts.join('').replace(/\s/g, '');
    for (const text of stringsIn(content)) {
      expect(drawn).toContain(text.replace(/\s/g, ''));
    }
    expect(drawn).not.toContain('DRAFT');
    expect(glyphsIn(pdf)).not.toContain(0);
    expect(pdf.toString('latin1').includes('NotoSansDevanagari')).toBe(hindi);
    expect(texts).toContain(`Page 1 of ${pageCount(pdf)}`);
  });

  it('a draft is stamped on every page', async () => {
    const terms = 'One more rule about the flat, and another one after it.\n'.repeat(80);
    const content = contentOf({ terms }, {}, 'DRAFT');
    const { result: pdf, texts } = await drawnBy(() => renderAgreement(content, { draft: true }));
    const pages = pageCount(pdf);
    expect(pages).toBeGreaterThan(3);
    expect(texts.filter((text) => text === 'DRAFT')).toHaveLength(pages);
    expect(texts.filter((text) => /^Page \d+ of \d+$/.test(text))).toHaveLength(pages);
  });

  it('the longest terms and names the API accepts still fit', async () => {
    for (const word of ['W', 'क्षत्रिय ']) {
      const long = (length: number) => word.repeat(length).slice(0, length);
      const content = contentOf(
        { terms: long(5000), tenants: [member(long(100))] },
        { businessName: long(200), businessAddress: long(500) },
      );
      const pdf = await renderAgreement(content, { draft: false });
      expect(pageCount(pdf)).toBeLessThan(12);
      expect(glyphsIn(pdf)).not.toContain(0);
    }
  });
});
