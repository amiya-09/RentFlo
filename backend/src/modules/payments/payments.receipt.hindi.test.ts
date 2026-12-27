import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { drawnBy, glyphsIn, pageCount } from '../../test/pdfHelpers.js';
import { me, primary, recordCash, tokenOf } from '../../test/portalHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Receipts whose names are in Hindi, in English and in both (group G), through both endpoints.

beforeEach(() => void vi.spyOn(console, 'log').mockImplementation(() => {}));

describe('a receipt', () => {
  it.each([
    ['English', 'Priya Sharma', 'Sunrise Rentals', false],
    ['Hindi', 'प्रिया शर्मा', 'श्री गणेश प्रॉपर्टीज़', true],
    ['both', 'Priya Sharma (प्रिया शर्मा)', 'श्री Ganesh Rentals', true],
  ])('in %s shows every letter', async (_language, name, businessName, hindi) => {
    await prisma.appSettings.create({ data: { id: 1, businessName, businessAddress: 'Pune' } });
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const tenantId = await newTenant(owner, name, 'priya@example.com');
    const leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', [primary(tenantId)]);
    const charge = await api(owner).post('/invoices', {
      leaseId,
      lines: [{ kind: 'OTHER', description: 'Key', amountPaise: 50_000 }],
    });
    expect(charge.status, JSON.stringify(charge.body)).toBe(201);
    const paymentId = await recordCash(owner, charge.body.invoice.id, tenantId, 50_000);

    const path = `/payments/${paymentId}/receipt`;
    const token = await tokenOf(tenantId);
    for (const read of [() => api(owner).get(path), () => me(token, path)]) {
      const { result, texts } = await drawnBy(async () => read());
      expect(result.status).toBe(200);
      const pdf: Buffer = result.body;
      expect(texts.join('')).toContain(name);
      expect(texts.join('')).toContain(businessName);
      expect(glyphsIn(pdf).length).toBeGreaterThan(100);
      expect(glyphsIn(pdf)).not.toContain(0);
      expect(pageCount(pdf)).toBe(1);
      expect(pdf.toString('latin1').includes('NotoSansDevanagari')).toBe(hindi);
    }
  });
});
