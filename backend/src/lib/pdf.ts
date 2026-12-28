import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import PDFDocument from 'pdfkit';

// Making a PDF (piece 36), for receipts, lease agreements and reports. Knows nothing about either: the
// caller draws. Text that somebody typed goes through writeText (pdfText.ts), which also knows
// Hindi.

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
// For names and addresses in Hindi (group G). A PDF only carries the fonts it uses.
const HINDI_REGULAR = readFileSync(join(fontsFolder, 'NotoSansDevanagari-Regular.ttf'));
const HINDI_BOLD = readFileSync(join(fontsFolder, 'NotoSansDevanagari-Bold.ttf'));

// The two names a drawing may use: doc.font('bold').
export type PdfFont = 'regular' | 'bold';

// One A4 document, finished in memory. If anything goes wrong the caller gets an error and
// nothing has been sent yet; streaming it would have answered 200 and then half a file.
//
// `draw` may be async: a long drawing lets other requests in between (src/lib/breather.ts).
export async function renderPdf(
  title: string,
  draw: (doc: PDFKit.PDFDocument) => void | Promise<void>,
  { layout = 'portrait', margin = 50 }: { layout?: 'portrait' | 'landscape'; margin?: number } = {},
): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    layout,
    margin,
    font: '', // no built-in font: every text uses one of ours
    info: { Title: title },
    displayTitle: true, // the window shows the title, not the file name
    lang: 'en-IN',
    // Pages are kept until the end, so "page 2 of 4" can be added once their number is known.
    bufferPages: true,
  });
  // pdfkit hands the file over in pieces, through events. A Promise turns "wait for the 'end'
  // event" into something we can await.
  const file = new Promise<Buffer>((resolve, reject) => {
    const pieces: Buffer[] = [];
    doc.on('data', (piece: Buffer) => pieces.push(piece));
    doc.on('end', () => resolve(Buffer.concat(pieces)));
    doc.on('error', reject);
  });
  const drawAll = async () => {
    doc.registerFont('regular' satisfies PdfFont, REGULAR);
    doc.registerFont('bold' satisfies PdfFont, BOLD);
    doc.registerFont('hindi-regular', HINDI_REGULAR);
    doc.registerFont('hindi-bold', HINDI_BOLD);
    doc.font('regular');
    await draw(doc);
    doc.end();
  };
  // Both together, so an error on either side reaches the caller, whichever comes first.
  const [finished] = await Promise.all([file, drawAll()]);
  return finished;
}
