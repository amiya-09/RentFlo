import ExcelJS from 'exceljs';
import type { Cell, ReportDocument, ReportTable } from './reportDocument.js';

// A report as an Excel workbook (group H): a sheet per table, and one saying what it is.
//
// Real values, so the Owner or their accountant can add, sort and filter: money is a number in
// rupees, a date is a date.
//
// Text is always text. A tenant's name or an expense's description is typed by somebody, and
// Excel reads "=HYPERLINK(…)" typed into a cell as a formula to run. A formula in the file has a
// type of its own ({ formula: … } to exceljs); a string is stored as a string, whatever it
// starts with. '@' is Excel's Text format: it stays text when somebody edits the cell, too.

const FORMATS: Record<Cell['kind'], string> = {
  text: '@',
  money: '#,##0.00',
  date: 'dd mmm yyyy',
  number: '0',
  percent: '0.0"%"',
};

function valueOf(cell: Cell): string | number | Date {
  switch (cell.kind) {
    case 'text':
      return cell.text;
    case 'money':
      // The one place paise become a fraction: a spreadsheet has no other numbers. Two decimals
      // of a number this size are exact enough to add up right.
      return cell.paise / 100;
    case 'date':
      return cell.day; // exceljs takes its UTC date, which is the calendar day
    case 'number':
    case 'percent':
      return cell.value;
  }
}

function writeRow(sheet: ExcelJS.Worksheet, cells: (Cell | null)[], bold = false): void {
  const row = sheet.addRow([]);
  cells.forEach((cell, i) => {
    if (cell !== null) {
      const target = row.getCell(i + 1);
      target.value = valueOf(cell);
      target.numFmt = FORMATS[cell.kind];
      target.alignment = { vertical: 'top', wrapText: cell.kind === 'text' };
      if (bold) {
        target.font = { bold: true };
      }
    }
  });
}

function addTable(workbook: ExcelJS.Workbook, { title, columns, rows, totals }: ReportTable): void {
  // The header stays in view while scrolling.
  const sheet = workbook.addWorksheet(title, { views: [{ state: 'frozen', ySplit: 1 }] });
  writeRow(
    sheet,
    columns.map(({ header }) => ({ kind: 'text', text: header })),
    true,
  );
  columns.forEach(({ width, right }, i) => {
    sheet.getColumn(i + 1).width = width;
    if (right) {
      sheet.getRow(1).getCell(i + 1).alignment = { horizontal: 'right' };
    }
  });
  for (const row of rows) {
    writeRow(sheet, row);
  }
  if (totals !== null) {
    writeRow(sheet, totals, true);
  }
}

export async function renderExcel(report: ReportDocument): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'RentFlo';
  const about = workbook.addWorksheet('About');
  about.getColumn(1).width = 90;
  for (const line of [
    report.title,
    report.period,
    report.business,
    report.prepared,
    'Amounts are in rupees.',
    ...report.notes,
  ]) {
    writeRow(about, [{ kind: 'text', text: line }], line === report.title);
  }
  for (const table of report.tables) {
    addTable(workbook, table);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
