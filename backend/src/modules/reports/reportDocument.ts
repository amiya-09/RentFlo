// What a report says, before anybody decides whether it's a PDF or an Excel file (group H). Both
// drawers get the same document, so the two files can't disagree.

// A discriminated union: `kind` says which field the cell has, and a drawer that forgets a kind
// doesn't compile. null is an empty cell.
export type Cell =
  | { kind: 'text'; text: string }
  | { kind: 'money'; paise: number }
  | { kind: 'date'; day: Date } // UTC midnight of a calendar day
  | { kind: 'number'; value: number }
  | { kind: 'percent'; value: number }; // 86.4 for 86.4%

export interface ReportTable {
  title: string; // the Excel sheet's name, so at most 31 characters
  columns: { header: string; width: number; right: boolean }[]; // width: relative to the others
  rows: (Cell | null)[][];
  totals: (Cell | null)[] | null;
}

export interface ReportDocument {
  title: string;
  period: string;
  business: string;
  prepared: string;
  notes: string[]; // how to read it
  tables: ReportTable[];
}

export const text = (value: string | null): Cell | null =>
  value === null || value === '' ? null : { kind: 'text', text: value };
export const money = (paise: number | null): Cell | null =>
  paise === null ? null : { kind: 'money', paise };
export const date = (day: Date | null): Cell | null =>
  day === null ? null : { kind: 'date', day };
export const number = (value: number): Cell => ({ kind: 'number', value });
export const percent = (value: number | null): Cell | null =>
  value === null ? null : { kind: 'percent', value };

// One column of a table whose rows are R's. The table's cells come from `cell`; `total` gives
// the cell under the column from all the rows.
export interface Column<R> {
  header: string;
  width: number;
  right?: boolean; // figures stand under each other from the right
  cell: (row: R) => Cell | null;
  total?: (rows: readonly R[]) => Cell | null;
}

// A money column that is added up. The total is summed from the rows that are listed, so it
// can't be about anything else.
export function moneyColumn<R>(
  header: string,
  width: number,
  paiseOf: (row: R) => number | null,
): Column<R> {
  return {
    header,
    width,
    right: true,
    cell: (row) => money(paiseOf(row)),
    total: (rows) => money(rows.reduce((sum, row) => sum + (paiseOf(row) ?? 0), 0)),
  };
}

export function table<R>(
  title: string,
  rows: readonly R[],
  columns: readonly Column<R>[],
): ReportTable {
  const hasTotals = columns.some(({ total }) => total !== undefined);
  const totals = columns.map(({ total }) => total?.(rows) ?? null);
  return {
    title,
    columns: columns.map(({ header, width, right = false }) => ({ header, width, right })),
    rows: rows.map((row) => columns.map(({ cell }) => cell(row))),
    totals: hasTotals ? [totals[0] ?? text('Total'), ...totals.slice(1)] : null,
  };
}
