import { describe, expect, it } from 'vitest';
import { DEFAULT_BILLING_SETTINGS, readBillingSettings } from './billingSettings.js';
import { prisma } from './prisma.js';

// The test database is emptied before every test, so each starts with no settings row.

describe('readBillingSettings', () => {
  it('falls back to exactly the column defaults when there is no settings row', async () => {
    expect(await readBillingSettings(prisma)).toEqual(DEFAULT_BILLING_SETTINGS);

    // Let Postgres fill in every default, then compare: if a migration changes a column
    // default, this fails until the fallback is changed to match.
    const created = await prisma.appSettings.create({
      data: { businessName: 'Sharma Properties', businessAddress: '12 MG Road, Jaipur 302001' },
      select: { invoiceGenerationDay: true, invoiceDueDay: true, timezone: true },
    });
    expect(created).toEqual(DEFAULT_BILLING_SETTINGS);
  });

  it('returns the stored settings when the row exists', async () => {
    await prisma.appSettings.create({
      data: {
        businessName: 'Sharma Properties',
        businessAddress: '12 MG Road, Jaipur 302001',
        invoiceGenerationDay: 3,
        invoiceDueDay: 10,
        timezone: 'Pacific/Kiritimati',
      },
    });

    expect(await readBillingSettings(prisma)).toEqual({
      invoiceGenerationDay: 3,
      invoiceDueDay: 10,
      timezone: 'Pacific/Kiritimati',
    });
  });
});
