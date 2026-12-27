// Advice that rides along with a successful response (ARCHITECTURE §1 "Warnings"). A
// separate union from ErrorCode: a warning never changes the status code. Shared by every
// module that warns, so all warning codes live in one place, as ErrorCode's do.
export type WarningCode =
  | 'FLAT_NUMBER_IN_BUILDING'
  | 'FLAT_OCCUPIED'
  | 'NOTICE_SHORTER_THAN_AGREED'
  | 'RENT_MONTH_WAIVED' // a rent invoice is VOID, so its month can't be billed again (void, piece 24; generate, piece 21)
  | 'MONTH_BILLED_SHORT' // a month's rent was billed only to a notice that was withdrawn (withdraw-notice and end, piece 26)
  | 'UNBILLED_MONTHS' // ending a lease with months that never got a rent invoice (piece 26)
  | 'MOVE_OUT_DIFFERS_FROM_NOTICE' // ending on another day than the notice said (piece 26)
  | 'BACKDATED_START' // activation billed only the current month of a lease that began earlier (piece 22)
  | 'UNPAID_INVOICES' // a deposit settled while the tenants still owe what it couldn't pay (piece 27b)
  | 'RAZORPAY_REFUSED' // a refund through Razorpay was refused when asked, and undone at once (piece 38c)
  | 'RAZORPAY_NO_ANSWER' // a refund through Razorpay is recorded, but Razorpay didn't answer: the poll asks again (piece 38c)
  | 'NO_RECIPIENTS' // an announcement published where nobody lives, so no email went out (group F)
  | 'RAZORPAY_BUSY'; // a refund through Razorpay is recorded, but Razorpay is rate-limiting us: the poll sends it (piece 38d)

export interface Warning {
  code: WarningCode;
  message: string;
}
