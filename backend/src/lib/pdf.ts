import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import PDFDocument from 'pdfkit';

// Making a PDF (piece 36). Receipts use it now; agreements, invoices and reports can later.
// Knows nothing about payments: the caller draws.

// The nearest assets/fonts folder at or above this file. Not a fixed '../../assets', because
// the distance differs: src/lib/pdf.ts under tsx, dist/src/lib/pdf.js after a build. tsc doesn't
// copy fonts, so a deployment ships backend/assets next to dist (HANDOFF §9).
function findFonts(): string {
  let folder = import.meta.dirname;
  for (;;) {
    const fonts = join(folder, 'assets', 'fonts');
    if (existsSync(fonts)) {
      return fonts;
    }
    const parent = dirname(folder);
    if (parent === folder) {
      throw new Error(`No assets/fonts folder above ${import.meta.dirname}`);
    }
    folder = parent;
  }
}

// Read once, when the app starts: a missing font stops it then, not at the first receipt.
// Noto Sans because the fonts built into PDF have no ₹. Open licence: OFL.txt beside the fonts.
const fontsFolder = findFonts();
const REGULAR = readFileSync(join(fontsFolder, 'NotoSans-Regular.ttf'));
const BOLD = readFileSync(join(fontsFolder, 'NotoSans-Bold.ttf'));

// The two names a drawing may use: doc.font('bold').
export type PdfFont = 'regular' | 'bold';

// One A4 document, finished in memory. If anything goes wrong the caller gets an error and
// nothing has been sent yet; streaming it would have answered 200 and then half a file.
//
// pdfkit hands the file over in pieces, through events. A Promise turns "wait for the 'end'
// event" into something we can await; an error thrown by `draw` in here rejects it too.
export function renderPdf(title: string, draw: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 50,
      font: '', // no built-in font: every text uses one of ours
      info: { Title: title },
      displayTitle: true, // the window shows the title, not the file name
      lang: 'en-IN',
    });
    const pieces: Buffer[] = [];
    doc.on('data', (piece: Buffer) => pieces.push(piece));
    doc.on('end', () => resolve(Buffer.concat(pieces)));
    doc.on('error', reject);
    doc.registerFont('regular' satisfies PdfFont, REGULAR);
    doc.registerFont('bold' satisfies PdfFont, BOLD);
    doc.font('regular');
    draw(doc);
    doc.end();
  });
}
