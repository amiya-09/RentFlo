import { renderPdf } from '../../lib/pdf.js';
import { writeText, type TextStyle } from '../../lib/pdfText.js';
import type { InvoicePdfData } from './invoices.pdf.data.js';

// Puts an invoice's text on A4 pages (piece 72). It decides where, never what: that's
// invoicePdfData. Positions are in points (1/72 inch), as on the receipt. Unlike a receipt it can
// run to more pages: 20 lines, and any number of payments.

const LEFT = 50; // the document's margin
const RIGHT = 545;
const WIDTH = RIGHT - LEFT;
const VALUE_LEFT = 160; // the second column
const AMOUNT_WIDTH = 120;
const BOTTOM = 792; // where the text area ends
const GREY = '#555555';
const RED = '#c00000';

const BODY: TextStyle = { font: 'regular', size: 10, color: 'black' };
const LABEL: TextStyle = { ...BODY, color: GREY };
const STRONG: TextStyle = { font: 'bold', size: 12, color: 'black' };

function drawStamp(doc: PDFKit.PDFDocument, word: string): void {
  const middle: [number, number] = [doc.page.width / 2, 330];
  doc.save();
  doc.rotate(-40, { origin: middle });
  doc.font('bold').fontSize(100).fillColor(RED, 0.18);
  doc.text(word, middle[0] - doc.widthOfString(word) / 2, middle[1] - 70, { lineBreak: false });
  doc.restore();
}

export function renderInvoice(data: InvoicePdfData): Promise<Buffer> {
  return renderPdf(data.number, (doc) => {
    // Starts a new page unless `height` more points fit on this one.
    const makeRoom = (y: number, height: number): number => {
      if (y + height <= BOTTOM) {
        return y;
      }
      doc.addPage();
      return doc.page.margins.top;
    };
    const rule = (y: number): number => {
      doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.5).strokeColor('#bbbbbb').stroke();
      return y + 10;
    };
    // A text on the left and its amount on the right, kept together on one page. The most a
    // text may take is five lines, so there is always room for it after makeRoom.
    const amountRow = (y: number, label: string, amount: string, style: TextStyle): number => {
      const top = makeRoom(y, 72);
      const below = writeText(doc, label, style, {
        x: LEFT,
        y: top,
        width: WIDTH - AMOUNT_WIDTH - 10,
        height: 70,
      });
      const right = {
        x: RIGHT - AMOUNT_WIDTH,
        y: top,
        width: AMOUNT_WIDTH,
        align: 'right',
      } as const;
      return Math.max(below, writeText(doc, amount, style, right)) + 4;
    };

    // Header, as on the receipt: the business on the left, the invoice on the right.
    const { business } = data;
    const nameSize = business.name.length > 90 ? 10 : 15;
    let leftY = writeText(
      doc,
      business.name,
      { ...STRONG, size: nameSize },
      { x: LEFT, y: 50, width: 290, height: 62 },
    );
    leftY = writeText(
      doc,
      business.address,
      { ...LABEL, size: 9 },
      { x: LEFT, y: leftY + 2, width: 290, height: 161 },
    );
    const corner = { x: RIGHT - 180, width: 180, align: 'right' } as const;
    let rightY = writeText(doc, 'INVOICE', { ...STRONG, size: 15 }, { ...corner, y: 50 });
    rightY = writeText(doc, data.number, { ...BODY, size: 11 }, { ...corner, y: rightY + 2 });
    let y = rule(Math.max(leftY, rightY) + 14) + 4;
    // In words too: for a black-and-white print, and for a screen reader.
    if (data.notice !== null) {
      const style: TextStyle = { font: 'bold', size: 11, color: RED };
      y = writeText(doc, data.notice, style, { x: LEFT, y, width: WIDTH }) + 12;
    }

    for (const { label, value } of data.rows) {
      writeText(doc, label, LABEL, { x: LEFT, y, width: VALUE_LEFT - LEFT - 10 });
      const box = { x: VALUE_LEFT, y, width: RIGHT - VALUE_LEFT, height: 166 };
      y = writeText(doc, value, BODY, box) + 6;
    }

    y = rule(y + 6);
    for (const { label, amount } of data.lines) {
      y = amountRow(y, label, amount, BODY);
    }
    y = rule(y + 4);
    y = amountRow(y, 'Total', data.total, STRONG);
    for (const { label, amount } of data.paid) {
      y = amountRow(y, label, amount, BODY);
    }
    y = amountRow(y + 2, 'Balance due', data.balance, STRONG);

    if (data.creditNotes.length > 0) {
      y = makeRoom(y + 12, 60);
      y = writeText(doc, 'Credit notes', STRONG, { x: LEFT, y, width: WIDTH }) + 2;
      const how =
        "A credit note becomes the lease's credit, which pays this invoice first and then others.";
      y = writeText(doc, how, { ...LABEL, size: 9 }, { x: LEFT, y, width: WIDTH }) + 4;
      for (const note of data.creditNotes) {
        y =
          writeText(doc, note, BODY, { x: LEFT, y: makeRoom(y, 72), width: WIDTH, height: 70 }) + 4;
      }
    }
    y = makeRoom(y + 22, 14);
    writeText(doc, data.footer, { ...LABEL, size: 8 }, { x: LEFT, y, width: WIDTH });

    const { start, count } = doc.bufferedPageRange();
    for (let i = 0; i < count; i += 1) {
      doc.switchToPage(start + i);
      if (data.stamp !== null) {
        drawStamp(doc, data.stamp); // over the text, on every page
      }
      if (count > 1) {
        doc.font('regular').fontSize(8).fillColor(GREY);
        // No line breaking: below the margin, it would start a new page.
        doc.text(`Page ${i + 1} of ${count}`, LEFT, 805, { lineBreak: false });
      }
    }
  });
}
