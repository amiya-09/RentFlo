// Advice that rides along with a successful response (ARCHITECTURE §1 "Warnings"). A
// separate union from ErrorCode: a warning never changes the status code. Shared by every
// module that warns, so all warning codes live in one place, as ErrorCode's do.
export type WarningCode =
  | 'FLAT_NUMBER_IN_BUILDING'
  | 'FLAT_OCCUPIED'
  | 'NOTICE_SHORTER_THAN_AGREED'
  | 'RENT_MONTH_WAIVED' // generate found a VOID rent invoice: the month was waived (piece 21)
  | 'BACKDATED_START'; // activation billed only the current month of a lease that began earlier (piece 22)

export interface Warning {
  code: WarningCode;
  message: string;
}
