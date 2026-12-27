import type { Response } from 'express';

// A PDF to download: receipts, invoices, agreements. `filename` is always made from our own
// numbers and dates, so it's safe in a header as it is. no-store: it's personal, and what it says
// can change before the next download (a payment reversed, an invoice voided).
export function sendPdf(res: Response, filename: string, pdf: Buffer): void {
  res
    .status(200)
    .set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    })
    .send(pdf);
}
