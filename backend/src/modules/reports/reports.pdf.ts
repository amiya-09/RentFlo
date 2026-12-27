import { shortDayLabel } from '../../lib/dates.js';
import { formatRupees } from '../../lib/money.js';
import { renderPdf } from '../../lib/pdf.js';
import { writeText, type TextStyle } from '../../lib/pdfText.js';
import type { Cell, ReportDocument, ReportTable } from './reportDocument.js';

// A report as a PDF (group H): the same document as the Excel file, on A4 lying down, because the
// tables are wide. The header row is repeated on every page.

const LEFT = 40;
const RIGHT = 802; // A4 on its side is 842 points wide
const WIDTH = RIGHT - LEFT;
const TOP = 40;
const BOTTOM = 540;
const GAP = 8; // between two columns
const ROW = 24; // two lines of text; anything longer ends in "…"
const GREY = '#555555';

const BODY: TextStyle = { font: 'regular', size: 8, color: 'black' };
const BOLD: TextStyle = { ...BODY, font: 'bold' };
const SMALL: TextStyle = { font: 'regular', size: 9, color: GREY };

function textOf(cell: Cell): string {
  switch (cell.kind) {
    case 'text':
      return cell.text;
    case 'money':
      return formatRupees(cell.paise);
    case 'date':
      return `${shortDayLabel(cell.day)} ${cell.day.getUTCFullYear()}`;
    case 'number':
      return String(cell.value);
    case 'percent':
      return `${cell.value.toFixed(1)}%`;
  }
}

function drawTable(doc: PDFKit.PDFDocument, table: ReportTable, top: number): number {
  // Each column's share of the page, by its width among the others.
  const all = table.columns.reduce((sum, { width }) => sum + width, 0);
  let x = LEFT;
  const columns = table.columns.map((column) => {
    const width = (column.width / all) * (WIDTH + GAP) - GAP;
    const placed = { ...column, x, width };
    x += width + GAP;
    return placed;
  });
  const line = (y: number) =>
    doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.5).strokeColor('#bbbbbb').stroke();
  const drawRow = (texts: string[], style: TextStyle, y: number) => {
    columns.forEach((column, i) => {
      const { x: left, width } = column;
      const align = column.right ? 'right' : 'left';
      writeText(doc, texts[i] ?? '', style, { x: left, y, width, align, height: ROW - 1 });
    });
  };
  const drawHeader = (y: number): number => {
    drawRow(
      columns.map(({ header }) => header),
      BOLD,
      y,
    );
    line(y + ROW);
    return y + ROW + 4;
  };

  // The title, the header and at least two rows together.
  let y = top;
  if (y + 100 > BOTTOM) {
    doc.addPage();
    y = TOP;
  }
  y = writeText(doc, table.title, { ...BOLD, size: 11 }, { x: LEFT, y, width: WIDTH }) + 4;
  y = drawHeader(y);
  const texts = (cells: (Cell | null)[]) =>
    cells.map((cell) => (cell === null ? '' : textOf(cell)));
  const nextRow = () => {
    if (y + ROW > BOTTOM) {
      doc.addPage();
      y = drawHeader(TOP);
    }
  };
  if (table.rows.length === 0) {
    y = writeText(doc, 'Nothing in this period.', SMALL, { x: LEFT, y, width: WIDTH }) + 6;
  }
  for (const row of table.rows) {
    nextRow();
    drawRow(texts(row), BODY, y);
    y += ROW;
  }
  if (table.totals !== null) {
    nextRow();
    line(y - 2);
    drawRow(texts(table.totals), BOLD, y + 2);
    y += ROW + 2;
  }
  return y + 16;
}

export function renderReportPdf(report: ReportDocument): Promise<Buffer> {
  return renderPdf(
    report.title,
    (doc) => {
      const full = { x: LEFT, width: WIDTH };
      let y = writeText(doc, report.title, { ...BOLD, size: 16 }, { ...full, y: TOP });
      y = writeText(doc, report.period, { ...BODY, size: 11 }, { ...full, y }) + 2;
      y = writeText(doc, `${report.business}. ${report.prepared}`, SMALL, { ...full, y });
      for (const note of report.notes) {
        y = writeText(doc, note, SMALL, { ...full, y });
      }
      y += 12;
      for (const table of report.tables) {
        y = drawTable(doc, table, y);
      }
      // Now that the number of pages is known.
      const { start, count } = doc.bufferedPageRange();
      for (let i = 0; i < count; i += 1) {
        doc.switchToPage(start + i);
        doc.font('regular').fontSize(8).fillColor(GREY);
        doc.text(`Page ${i + 1} of ${count}`, LEFT, 558, { lineBreak: false });
      }
    },
    { layout: 'landscape', margin: 30 },
  );
}
