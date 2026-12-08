// Advice that rides along with a successful response (ARCHITECTURE §1 "Warnings"). A
// separate union from ErrorCode: a warning never changes the status code. Shared by every
// module that warns, so all warning codes live in one place, as ErrorCode's do.
export type WarningCode = 'FLAT_NUMBER_IN_BUILDING' | 'FLAT_OCCUPIED';

export interface Warning {
  code: WarningCode;
  message: string;
}
