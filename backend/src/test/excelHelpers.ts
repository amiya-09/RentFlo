import { inflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';

// Looking inside an Excel file (group H).

export async function openExcel(file: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  // exceljs's types ask for an older Buffer type than Node's own.
  await workbook.xlsx.load(file as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  return workbook;
}

// A sheet's rows as plain values, the header first.
export function rowsOf(workbook: ExcelJS.Workbook, sheet: string): ExcelJS.CellValue[][] {
  const found = workbook.getWorksheet(sheet);
  if (found === undefined) {
    throw new Error(`No sheet "${sheet}": ${workbook.worksheets.map((s) => s.name).join(', ')}`);
  }
  const rows: ExcelJS.CellValue[][] = [];
  found.eachRow((row) => {
    rows.push(found.columns.map((_, i) => row.getCell(i + 1).value));
  });
  return rows;
}

// The files inside, as text: an .xlsx is a zip of XML. Read from the zip's directory at its end,
// so it's what Excel gets, not what exceljs makes of it.
export function filesIn(zip: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  const directoryEnd = zip.lastIndexOf('PK\u0005\u0006');
  let at = zip.readUInt32LE(directoryEnd + 16);
  for (let left = zip.readUInt16LE(directoryEnd + 10); left > 0; left -= 1) {
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const local = zip.readUInt32LE(at + 42);
    const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const packed = zip.subarray(from, from + size);
    const isPacked = zip.readUInt16LE(at + 10) !== 0;
    files.set(name, (isPacked ? inflateRawSync(packed) : packed).toString('utf8'));
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}
