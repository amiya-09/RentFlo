import { describe, expect, it } from 'vitest';
import { drawnBy, glyphsIn, pageCount } from '../../test/pdfHelpers.js';
import { renderPdf } from '../../lib/pdf.js';
import type { ReceiptData } from './payments.receipt.data.js';
import { renderReceipt } from './payments.receipt.draw.js';

// Piece 36: the PDF itself, lightly. What it says is payments.receipt.data.test.ts; how it looks
// needs eyes.

const DATA: ReceiptData = {
  number: 'RCPT-2026-000045',
  business: { name: 'Sunrise Rentals', address: '12 MG Road, Bengaluru 560001' },
  stamp: null,
  rows: [
    { label: 'Received from', value: 'Priya Sharma' },
    { label: 'Flat', value: '101, Sunrise Apartments\n4 Park Street, Pune' },
  ],
  amount: '₹15,000',
  split: [
    { label: 'Applied to INV-2026-000901', amount: '₹10,000' },
    { label: "Added to the lease's credit", amount: '₹5,000' },
  ],
  refunds: [],
};
const REVERSED: ReceiptData = {
  ...DATA,
  stamp: { word: 'REVERSED', sentence: 'REVERSED on 12 December 2026.' },
};

// Every string in the data, however deep.
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(stringsIn) : [];
}

describe('renderReceipt', () => {
  it('is one A4 page in our own fonts, titled with the receipt number', async () => {
    const pdf = await renderReceipt(DATA);
    const file = pdf.toString('latin1');
    expect(file.startsWith('%PDF-')).toBe(true);
    expect(file.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pageCount(pdf)).toBe(1);
    expect(file).toContain('/MediaBox [0 0 595.28 841.89]');
    // "/Title 14 0 R" points at object 14, which holds the text.
    const title = file.match(/\/Title (\d+) 0 R/)?.[1];
    expect(file).toContain(`\n${title} 0 obj\n(RCPT-2026-000045)\n`);
    expect(file).toContain('/DisplayDocTitle true');
    const fonts = [...file.matchAll(/\/BaseFont \/[A-Z]{6}\+(\S+)/g)].map(([, name]) => name);
    expect([...new Set(fonts)].sort()).toEqual(['NotoSans-Bold', 'NotoSans-Regular']);
    expect(file).not.toContain('Helvetica');
  });

  it('draws everything in the data, with a real ₹', async () => {
    const { result: pdf, texts } = await drawnBy(() => renderReceipt(DATA));
    expect(texts).toEqual(expect.arrayContaining(stringsIn(DATA)));
    expect(texts.join()).not.toContain('REVERSED');
    const glyphs = glyphsIn(pdf);
    expect(glyphs.length).toBeGreaterThan(150); // the check below did read them
    expect(glyphs).not.toContain(0);
  });

  it('the helper does notice a character the font lacks', async () => {
    const pdf = await renderPdf('x', (doc) => void doc.text('प्रिया'));
    expect(glyphsIn(pdf)).toContain(0);
  });

  it('the stamp: the sentence, and the word across the page, last', async () => {
    const { result: pdf, texts } = await drawnBy(() => renderReceipt(REVERSED));
    expect(texts).toContain('REVERSED on 12 December 2026.');
    expect(texts.at(-1)).toBe('REVERSED');
    expect(pageCount(pdf)).toBe(1);
  });

  // The widest letter, at the longest the API accepts (settings, building, tenant, payment).
  it.each(['W', 'Wide words '])('still one page at the longest: %s', async (text) => {
    const long = (length: number) => text.repeat(length).slice(0, length);
    const pdf = await renderReceipt({
      ...REVERSED,
      number: 'RCPT-2026-1000000',
      business: { name: long(200), address: long(500) },
      rows: [
        { label: 'Received on', value: '10 December 2026' },
        { label: 'Received from', value: long(100) },
        { label: 'Flat', value: `${long(122)}\n${long(614)}` },
        { label: 'Invoice', value: 'INV-2026-1000000, rent for December 2026' },
        { label: 'Paid by', value: 'Bank transfer' },
        { label: 'Reference', value: long(100) },
      ],
      amount: '₹2,14,74,836.47',
    });
    expect(pageCount(pdf)).toBe(1);
  });
});

describe('renderPdf', () => {
  it('an error while drawing is the caller`s to handle', async () => {
    const broken = renderPdf('x', () => {
      throw new Error('no ink');
    });
    await expect(broken).rejects.toThrow('no ink');
  });
});
