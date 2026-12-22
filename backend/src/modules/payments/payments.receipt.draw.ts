import { renderPdf, type PdfFont } from '../../lib/pdf.js';
import type { ReceiptData } from './payments.receipt.data.js';

// Puts a receipt's text on one A4 page (piece 36). It decides where, never what: that's
// receiptData. Positions are in points (1/72 inch) from the top left; A4 is 595 × 842.

const LEFT = 50; // the document's margin
const RIGHT = 545;
const WIDTH = RIGHT - LEFT;
const VALUE_LEFT = 160; // the second column
const GREY = '#555555';
const RED = '#c00000';

function drawStamp(doc: PDFKit.PDFDocument, word: string): void {
  // Around the middle of the text, not of the paper: a receipt fills only the upper half.
  const middle: [number, number] = [doc.page.width / 2, 290];
  doc.save();
  // Turn the paper around that point, write straight, then turn it back (restore). Nearly
  // see-through, so the text underneath stays readable.
  doc.rotate(-40, { origin: middle });
  doc
    .font('bold' satisfies PdfFont)
    .fontSize(110)
    .fillColor(RED, 0.18);
  doc.text(word, middle[0] - doc.widthOfString(word) / 2, middle[1] - 75, { lineBreak: false });
  doc.restore();
}

export function renderReceipt(data: ReceiptData): Promise<Buffer> {
  return renderPdf(data.number, (doc) => {
    const write = (
      text: string,
      font: PdfFont,
      size: number,
      color: string,
      x: number,
      y: number,
      options: PDFKit.Mixins.TextOptions,
    ): number => {
      doc.font(font).fontSize(size).fillColor(color).text(text, x, y, options);
      return doc.y; // just below it, however many lines it took
    };
    const line = (y: number): void => {
      doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.5).strokeColor('#bbbbbb').stroke();
    };
    const right = { width: 180, align: 'right' } as const;

    // Header: the business on the left, the receipt on the right.
    const { business, stamp } = data;
    // The most room a text may take, so that even the longest the API accepts stays on one page.
    // Real names and addresses never reach it; past it, the text ends in "…".
    const upTo = (width: number, height: number) => ({ width, height, ellipsis: true });
    const nameSize = business.name.length > 90 ? 10 : 15;
    let leftY = write(business.name, 'bold', nameSize, 'black', LEFT, 50, upTo(290, 62));
    leftY = write(business.address, 'regular', 9, GREY, LEFT, leftY + 2, upTo(290, 161));
    let rightY = write('RECEIPT', 'bold', 15, 'black', RIGHT - 180, 50, right);
    rightY = write(data.number, 'regular', 11, 'black', RIGHT - 180, rightY + 2, right);
    let y = Math.max(leftY, rightY) + 14;
    line(y);
    y += 14;
    // In words too: for a black-and-white print, and for a screen reader.
    if (stamp !== null) {
      y = write(stamp.sentence, 'bold', 11, RED, LEFT, y, { width: WIDTH }) + 12;
    }

    for (const { label, value } of data.rows) {
      write(label, 'regular', 10, GREY, LEFT, y, { width: VALUE_LEFT - LEFT - 10 });
      y = write(value, 'regular', 10, 'black', VALUE_LEFT, y, upTo(RIGHT - VALUE_LEFT, 166)) + 8;
    }

    y += 6;
    line(y);
    y += 14;
    write('Amount received', 'bold', 13, 'black', LEFT, y, { width: 300 });
    y = write(data.amount, 'bold', 13, 'black', RIGHT - 180, y, right) + 8;
    for (const { label, amount } of data.split) {
      write(label, 'regular', 10, GREY, LEFT + 12, y, { width: 300 });
      y = write(amount, 'regular', 10, 'black', RIGHT - 180, y, right) + 4;
    }
    // Refunds through Razorpay (piece 38c), each a sentence of its own.
    for (const sentence of data.refunds) {
      y = write(sentence, 'regular', 10, 'black', LEFT, y + 8, { width: WIDTH });
    }

    const footer = 'This receipt was created by computer and needs no signature.';
    write(footer, 'regular', 8, GREY, LEFT, y + 26, { width: WIDTH });

    if (stamp !== null) {
      drawStamp(doc, stamp.word); // last, so it lies over the text
    }
  });
}
