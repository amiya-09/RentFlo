import ExcelJS from 'exceljs';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { clearAnalyticsCache } from '../../lib/analyticsCache.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { freshOwner, moneyWorld, ownerPosts, summaryOf } from '../../test/analyticsHelpers.js';
import { filesIn, openExcel, rowsOf } from '../../test/excelHelpers.js';
import { addLeaseWithRoster, newTenant } from '../../test/leaseHelpers.js';
import { drawnBy, glyphsIn, pageCount } from '../../test/pdfHelpers.js';
import { coTenant, primary, tokenOf } from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { REPORT_TYPES } from './reports.schemas.js';

// GET /reports/:type (group H). NOW is 12:00 on 17 Dec 2026 in India.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T12:00:00+05:30'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// supertest reads an answer it doesn't know as text; this keeps the bytes.
async function download(path: string) {
  const res = await request(app)
    .get(`/api/v1/reports${path}`)
    .set('Authorization', `Bearer ${await freshOwner()}`)
    .buffer(true)
    .parse((stream, done) => {
      const pieces: Buffer[] = [];
      stream.on('data', (piece: Buffer) => pieces.push(piece));
      stream.on('end', () => done(null, Buffer.concat(pieces)));
    });
  return { status: res.status, headers: res.headers, file: res.body as Buffer };
}

async function excel(path: string) {
  const { status, file } = await download(`${path}${path.includes('?') ? '&' : '?'}format=xlsx`);
  expect(status, file.toString()).toBe(200);
  return { file, workbook: await openExcel(file) };
}

async function pdfTexts(path: string): Promise<string[]> {
  const { result, texts } = await drawnBy(() =>
    download(`${path}${path.includes('?') ? '&' : '?'}format=pdf`),
  );
  expect(result.status).toBe(200);
  return texts;
}

const lastRow = (rows: ExcelJS.CellValue[][]) => rows[rows.length - 1]!;

// A busy December: rent partly paid, a credit note, a payment undone, a charge and two expenses.
async function december() {
  const world = await moneyWorld();
  const november = await world.rent('2026-11');
  await world.pay(november, 1_500_000, '2026-11-20');
  const rent = await world.rent('2026-12');
  await world.pay(rent, 1_234_505, '2026-12-05'); // ₹12,345.05
  await world.creditNote(november, 100_000);
  const charge = await world.charge(75_025, '=HYPERLINK("http://bad.example","Click")');
  await world.reverse(await world.pay(rent, 10_000, '2026-12-06'));
  await world.pay(charge, 75_025, '2026-12-17');
  for (const [amountPaise, description, payee] of [
    [250_010, '=1+1', '+91 98765 43210'],
    [100_000, '-2 taps', '@plumber'],
  ] as const) {
    await ownerPosts('/expenses', {
      requestId: crypto.randomUUID(),
      category: 'REPAIRS',
      amountPaise,
      incurredOn: '2026-12-09',
      description,
      payee,
      paymentMethod: 'UPI',
    });
  }
  return world;
}

describe('Excel: what the cells are', () => {
  it('amounts are numbers in rupees and dates are dates', async () => {
    await december();
    const { workbook } = await excel('/expenses');
    const sheet = workbook.getWorksheet('Expenses')!;
    const cell = (address: string) => sheet.getCell(address);
    expect(cell('A2').type).toBe(ExcelJS.ValueType.Date);
    expect(cell('A2').value).toEqual(new Date('2026-12-09T00:00:00Z'));
    expect(cell('A2').numFmt).toBe('dd mmm yyyy');
    expect(cell('H2').type).toBe(ExcelJS.ValueType.Number);
    expect(cell('H2').value).toBe(2500.1);
    expect(cell('H2').numFmt).toBe('#,##0.00');
    expect(cell('H4').value).toBe(3500.1); // the total, a number too
  });

  it('text that starts like a formula stays text, in the file itself', async () => {
    const { priya } = await december();
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    await prisma.user.update({ where: { id: userId }, data: { name: '=cmd|"/c calc"!A1' } });
    const { file, workbook } = await excel('/expenses');
    const sheet = workbook.getWorksheet('Expenses')!;
    for (const [address, value] of [
      ['C2', '=1+1'],
      ['D2', '+91 98765 43210'],
      ['C3', '-2 taps'],
      ['D3', '@plumber'],
    ] as const) {
      expect(sheet.getCell(address).type).toBe(ExcelJS.ValueType.String);
      expect(sheet.getCell(address).value).toBe(value);
      expect(sheet.getCell(address).numFmt).toBe('@'); // still text once somebody edits it
    }
    const files = [filesIn(file)];
    for (const type of ['/monthly-collections', '/income', '/occupancy', '/tenants']) {
      files.push(filesIn((await excel(type)).file));
    }
    for (const parts of files) {
      const sheets = [...parts].filter(([name]) => name.startsWith('xl/worksheets/'));
      expect(sheets.length).toBeGreaterThanOrEqual(2);
      for (const [name, xml] of sheets) {
        expect(xml, name).not.toMatch(/<f[ >]/); // <f> is how a formula is stored
        expect(xml, name).not.toContain('hyperlink');
      }
    }
    expect(files.some((parts) => [...parts.values()].join().includes('=cmd|'))).toBe(true);
  });
});

describe('the totals are the figures on the screen', () => {
  it('income: Excel, PDF and the summary agree', async () => {
    await december();
    const { income } = await summaryOf();
    expect(income).toMatchObject({
      rentPaise: 1_334_505, // ₹1,000 of it from November's credit note
      chargesPaise: 75_025,
      creditNotesPaise: -100_000,
    });
    const { workbook } = await excel('/income?from=2026-12-01&to=2026-12-31');
    expect(lastRow(rowsOf(workbook, 'By month'))).toEqual([
      'Total',
      income.rentPaise / 100,
      income.chargesPaise / 100,
      income.creditNotesPaise / 100,
      income.totalPaise / 100,
    ]);
    const rows = rowsOf(workbook, 'Income');
    expect(lastRow(rows).at(-1)).toBe(income.totalPaise / 100);
    // The rows really add up to it, counted in paise.
    const listed = rows.slice(1, -1).map((row) => Math.round(Number(row.at(-1)) * 100));
    expect(listed.reduce((sum, paise) => sum + paise, 0)).toBe(income.totalPaise);

    const texts = await pdfTexts('/income?from=2026-12-01&to=2026-12-31');
    for (const paise of [
      income.rentPaise,
      income.chargesPaise,
      income.creditNotesPaise,
      income.totalPaise,
    ]) {
      expect(texts).toContain(formatRupees(paise));
    }
    expect(texts.at(-2)).toBe(formatRupees(income.totalPaise)); // before "Page 1 of 1"
  });

  it('monthly collections: Excel, PDF and the summary agree', async () => {
    await december();
    const { cash, billedPaise } = await summaryOf();
    const { workbook } = await excel('/monthly-collections');
    expect(lastRow(rowsOf(workbook, 'By month'))).toEqual([
      'Total',
      billedPaise / 100,
      cash.receivedPaise / 100,
      cash.rentAndChargesPaise / 100,
      cash.depositsPaise / 100,
      cash.creditPaise / 100,
      cash.refundedPaise / 100,
    ]);
    const payments = rowsOf(workbook, 'Payments');
    expect(payments.slice(1, -1).map((row) => [row[1], row.at(-1)])).toEqual([
      ['Payment', 12345.05],
      ['Payment', 100],
      ['Payment reversed', -100],
      ['Payment', 750.25],
    ]);
    expect(lastRow(payments).at(-1)).toBe(cash.receivedPaise / 100);
    const texts = await pdfTexts('/monthly-collections');
    expect(texts).toContain(formatRupees(cash.receivedPaise));
    expect(texts).toContain(formatRupees(billedPaise));
  });

  it('expenses and occupancy: Excel, PDF and the analytics agree', async () => {
    await december();
    await prisma.flat.updateMany({ data: { createdAt: new Date('2026-11-01T00:00:00+05:30') } });
    await clearAnalyticsCache();
    const owner = api(await freshOwner());
    const breakdown = (await owner.get('/analytics/expenses-breakdown')).body;
    const expenses = await excel('/expenses');
    expect(lastRow(rowsOf(expenses.workbook, 'By category')).at(-1)).toBe(
      breakdown.totalPaise / 100,
    );
    expect(lastRow(rowsOf(expenses.workbook, 'Expenses')).at(-1)).toBe(breakdown.totalPaise / 100);
    expect(await pdfTexts('/expenses')).toContain(formatRupees(breakdown.totalPaise));

    const { total } = (await owner.get('/analytics/occupancy')).body;
    const occupancy = await excel('/occupancy');
    for (const sheet of ['By building', 'Flats']) {
      expect(lastRow(rowsOf(occupancy.workbook, sheet)).slice(-3)).toEqual([
        total.daysLet,
        total.daysAvailable,
        total.percent,
      ]);
    }
    expect(await pdfTexts('/occupancy')).toContain(`${total.percent.toFixed(1)}%`);
  });
});

describe('the tenant list', () => {
  it('everyone here now; the rent and what is owed once per lease', async () => {
    const { priya, rent, emptyFlatId } = await moneyWorld();
    const owner = await freshOwner();
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const meera = await newTenant(owner, 'Meera Nair', 'meera@example.com');
    const gone = await newTenant(owner, 'Asha Iyer', 'asha@example.com');
    await prisma.tenant.update({ where: { id: gone }, data: { archivedAt: new Date() } });
    await addLeaseWithRoster(emptyFlatId, 'NOTICE', [primary(rahul), coTenant(priya)], {
      moveOutDate: '2026-12-31',
      monthlyRentPaise: 2_000_000,
    });
    await rent('2026-12', { status: 'PARTIALLY_PAID' });
    const { workbook } = await excel('/tenants');
    const rows = rowsOf(workbook, 'Tenants');
    const start = new Date('2026-01-01T00:00:00Z');
    expect(rows.slice(1)).toEqual([
      ['Meera Nair', 'meera@example.com', ...Array(9).fill(null)],
      [
        'Priya Sharma',
        'priya@example.com',
        null,
        'Sunrise Apartments',
        '101',
        'Primary',
        start,
        new Date('2027-12-31T00:00:00Z'),
        null,
        15000,
        7500,
      ],
      [
        'Priya Sharma',
        'priya@example.com',
        null,
        'Sunrise Apartments',
        '102',
        'Co-tenant',
        start,
        new Date('2026-11-30T00:00:00Z'),
        new Date('2026-12-31T00:00:00Z'),
        null,
        null,
      ],
      [
        'Rahul Verma',
        'rahul@example.com',
        null,
        'Sunrise Apartments',
        '102',
        'Primary',
        start,
        new Date('2026-11-30T00:00:00Z'),
        new Date('2026-12-31T00:00:00Z'),
        20000,
        0,
      ],
      ['Total', ...Array(8).fill(null), 35000, 7500],
    ]);
    expect(meera).toEqual(expect.any(String));
  });

  it('has no dates to choose', async () => {
    await moneyWorld();
    const res = await api(await freshOwner()).get(
      '/reports/tenants?format=pdf&from=2026-12-01&to=2026-12-02',
    );
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toEqual(['from']);
  });
});

describe('the files', () => {
  it('have a type, a name that says which days, and are never kept by a cache', async () => {
    await moneyWorld();
    for (const [query, name, type] of [
      ['/income?format=xlsx', 'income-2026-12-01-to-2026-12-17.xlsx', 'spreadsheetml.sheet'],
      [
        '/expenses?format=pdf&from=2026-04-01&to=2027-03-31',
        'expenses-2026-04-01-to-2027-03-31.pdf',
        'application/pdf',
      ],
      ['/tenants?format=pdf', 'tenants-2026-12-17.pdf', 'application/pdf'],
    ] as const) {
      const { status, headers } = await download(query);
      expect(status).toBe(200);
      expect(headers['content-type']).toContain(type);
      expect(headers['content-disposition']).toBe(`attachment; filename="${name}"`);
      expect(headers['cache-control']).toBe('no-store');
    }
  });

  it('a PDF of many pages repeats the header, numbers its pages and prints Hindi', async () => {
    const { priya } = await moneyWorld();
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    await prisma.user.update({ where: { id: userId }, data: { name: 'प्रिया शर्मा' } });
    await prisma.expense.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        category: 'REPAIRS' as const,
        amountPaise: 100 + i,
        incurredOn: new Date('2026-12-05'),
        description: `${'नल की मरम्मत और '.repeat(8)} ${i}`,
        paymentMethod: 'CASH' as const,
      })),
    });
    const { result, texts } = await drawnBy(() => download('/expenses?format=pdf'));
    const pages = pageCount(result.file);
    expect(pages).toBeGreaterThan(2);
    expect(texts).toContain(`Page ${pages} of ${pages}`);
    expect(texts.filter((text) => text === 'Description').length).toBeGreaterThanOrEqual(pages - 1);
    expect(glyphsIn(result.file)).not.toContain(0); // no empty boxes
    expect(await pdfTexts('/tenants')).toEqual(
      expect.arrayContaining([expect.stringContaining('प्रिया')]),
    );
  });

  it('are always read fresh: the cache is for the screen', async () => {
    const { rent, pay } = await moneyWorld();
    await pay(await rent('2026-12'), 1_500_000, '2026-12-17');
    await summaryOf();
    await prisma.payment.updateMany({ data: { amountPaise: 1_600_000 } }); // clears nothing
    const { workbook } = await excel('/monthly-collections');
    expect(lastRow(rowsOf(workbook, 'Payments')).at(-1)).toBe(16000);
  });

  it('refuses an unknown report, format, or range', async () => {
    await moneyWorld();
    const owner = api(await freshOwner());
    expect((await owner.get('/reports/salaries?format=pdf')).status).toBe(404);
    for (const query of ['', '?format=csv', '?format=pdf&from=2026-12-01']) {
      expect((await owner.get(`/reports/income${query}`)).status).toBe(400);
    }
  });

  it('a tenant is refused every one of them; so is nobody', async () => {
    const { priya } = await moneyWorld();
    for (const type of REPORT_TYPES) {
      const res = await api(await tokenOf(priya)).get(`/reports/${type}?format=xlsx`);
      expect(res.status).toBe(403);
      expect((await api('nonsense').get(`/reports/${type}?format=pdf`)).status).toBe(401);
    }
  });
});
