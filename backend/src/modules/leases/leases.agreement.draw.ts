import { renderPdf } from '../../lib/pdf.js';
import { writeText, type TextStyle } from '../../lib/pdfText.js';
import type { AgreementContent } from './leases.agreement.content.js';

// Puts an agreement's text on A4 pages (group G). It decides where, never what: that's
// agreementContent, and what was frozen from it. Positions are in points, as on the receipt.

const LEFT = 50; // the document's margin
const RIGHT = 545;
const WIDTH = RIGHT - LEFT;
const VALUE_LEFT = 160;
const BOTTOM = 792; // where the text area ends
const GREY = '#555555';

const BODY: TextStyle = { font: 'regular', size: 10, color: 'black' };
const LABEL: TextStyle = { font: 'regular', size: 10, color: GREY };
const HEADING: TextStyle = { font: 'bold', size: 11, color: 'black' };

function drawDraftStamp(doc: PDFKit.PDFDocument): void {
  const middle: [number, number] = [doc.page.width / 2, doc.page.height / 2];
  doc.save();
  doc.rotate(-50, { origin: middle });
  doc.font('bold').fontSize(150).fillColor('#c00000', 0.12);
  doc.text('DRAFT', middle[0] - doc.widthOfString('DRAFT') / 2, middle[1] - 100, {
    lineBreak: false,
  });
  doc.restore();
}

export function renderAgreement(
  content: AgreementContent,
  { draft }: { draft: boolean },
): Promise<Buffer> {
  return renderPdf('Lease agreement', (doc) => {
    // Starts a new page unless `height` more points fit on this one.
    const makeRoom = (y: number, height: number): number => {
      if (y + height <= BOTTOM) {
        return y;
      }
      doc.addPage();
      return doc.page.margins.top;
    };
    const line = (x: number, y: number, to: number): void => {
      doc.moveTo(x, y).lineTo(to, y).lineWidth(0.5).strokeColor('#999999').stroke();
    };
    const full = { x: LEFT, width: WIDTH };

    let y = writeText(
      doc,
      'LEASE AGREEMENT',
      { font: 'bold', size: 16, color: 'black' },
      { ...full, y: 50 },
    );
    y = writeText(doc, content.prepared, { ...LABEL, size: 9 }, { ...full, y: y + 2 }) + 10;
    y = writeText(doc, content.owner.name, HEADING, { ...full, y });
    y = writeText(doc, content.owner.address, { ...LABEL, size: 9 }, { ...full, y }) + 8;
    line(LEFT, y, RIGHT);
    y += 10;

    for (const { label, value } of content.facts) {
      y = makeRoom(y, 30);
      writeText(doc, label, LABEL, { x: LEFT, y, width: VALUE_LEFT - LEFT - 10 });
      y = writeText(doc, value, BODY, { x: VALUE_LEFT, y, width: RIGHT - VALUE_LEFT }) + 5;
    }
    y += 4;
    line(LEFT, y, RIGHT);
    y += 8;

    content.clauses.forEach(({ heading, paragraphs }, i) => {
      // Never a heading alone at the foot of a page: it takes three lines of text along.
      y = makeRoom(y + 6, 62);
      y = writeText(doc, `${i + 1}. ${heading}`, HEADING, { ...full, y }) + 2;
      for (const paragraph of paragraphs) {
        y = writeText(doc, paragraph, BODY, { ...full, y: makeRoom(y, 14) }) + 4;
      }
    });

    // Signed by hand, on paper: a name, and room to sign above a line.
    y = makeRoom(y + 10, 90);
    y = writeText(doc, 'Signatures', HEADING, { ...full, y }) + 4;
    for (const { role, name } of content.signatures) {
      y = makeRoom(y, 62);
      writeText(doc, role, LABEL, { x: LEFT, y, width: 100 });
      const below = writeText(doc, name === '' ? 'Name:' : name, name === '' ? LABEL : BODY, {
        x: VALUE_LEFT,
        y,
        width: RIGHT - VALUE_LEFT,
      });
      y = below + 24;
      line(VALUE_LEFT, y, 400);
      line(420, y, RIGHT);
      writeText(doc, 'Signature', { ...LABEL, size: 8 }, { x: VALUE_LEFT, y: y + 2, width: 200 });
      y = writeText(doc, 'Date', { ...LABEL, size: 8 }, { x: 420, y: y + 2, width: 100 }) + 10;
    }

    // Now that the number of pages is known.
    const { start, count } = doc.bufferedPageRange();
    for (let i = 0; i < count; i += 1) {
      doc.switchToPage(start + i);
      if (draft) {
        drawDraftStamp(doc);
      }
      doc.font('regular').fontSize(8).fillColor(GREY);
      // No line breaking: below the margin, it would start a new page.
      doc.text(`Page ${i + 1} of ${count}`, LEFT, 805, { lineBreak: false });
    }
  });
}
