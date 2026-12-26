import { addDays, firstDayOfMonth, lastDayOfMonth } from '../../lib/dates.js';

// Renewal activation's rules as pure functions (piece 28b, ARCHITECTURE §5 "Activating a
// renewal"), shared by the activation, its preview and the lease page's allowedActions, so
// they can't disagree.

// The first day a renewal can be activated: the 1st of the month the current lease's last
// day (the day before the renewal starts) falls in. From then on that last day is in a
// month that has been billed already or is billed now, so the move-out plan settles the
// old lease's rent exactly as `end` does. Earlier, months before the last day would never
// be billed. A renewal starting 1 Dec ends the old lease on 30 Nov: activatable from 1 Nov.
export function activatableFrom(renewalStart: Date): Date {
  return firstDayOfMonth(addDays(renewalStart, -1));
}

// The same rule turned round, for a database filter (?renewalReady=): the latest start date a
// renewal can have and be activatable on `today`. Its day before must fall in this month or
// earlier, so it starts on the 1st of next month at the latest.
export function lastReadyStart(today: Date): Date {
  return addDays(lastDayOfMonth(today), 1);
}

// How the deposit the old lease holds (`heldPaise`) covers the renewal's required deposit.
// The top-up is "required − held", not "new − old": it also covers whatever the old lease
// never collected. ₹20,000 held of ₹60,000, renewal ₹66,000 → top-up ₹46,000.
export interface DepositSplit {
  carriedOverPaise: number; // everything the old deposit held; it all leaves
  requiredPaise: number; // the renewal's depositPaise
  intoDepositPaise: number; // what the renewal's deposit starts with
  billedPaise: number; // billed on the renewal's DEPOSIT invoice (the top-up)
  toCreditPaise: number; // held above the new amount: the renewal's credit, not a refund
}

export function splitDeposit(heldPaise: number, requiredPaise: number): DepositSplit {
  return {
    carriedOverPaise: heldPaise,
    requiredPaise,
    intoDepositPaise: Math.min(heldPaise, requiredPaise),
    billedPaise: Math.max(0, requiredPaise - heldPaise),
    toCreditPaise: Math.max(0, heldPaise - requiredPaise),
  };
}

// ── The preview's projection ──

// An unpaid invoice of the old lease, as lease credit would pay it.
export interface PayableInvoice {
  id: string;
  availablePaise: number; // total − paid − online orders in progress
  isDeposit: boolean;
}

export interface CreditProjection {
  heldPaise: number; // in the old deposit once credit has paid what it can of its invoice
  creditPaise: number; // credit left on the old lease, which moves to the renewal
}

// What the old deposit and credit will hold after the move-out, before anything moves. The
// preview can't run applyLeaseCredit, so this follows its order (ARCHITECTURE §2.7): each
// credit note's credit pays its own invoice first, then the oldest unpaid; the final rent and
// any extra-days charge are issued last, so they're paid last.
export function projectCredit(input: {
  heldPaise: number;
  creditPaise: number; // waiting on the old lease now
  unpaid: readonly PayableInvoice[]; // oldest first (due date, then id)
  creditNotes: readonly { invoiceId: string; amountPaise: number }[];
  newInvoicesPaise: readonly number[];
}): CreditProjection {
  const open = input.unpaid.map((invoice) => ({ ...invoice }));
  let credit = input.creditPaise;
  let held = input.heldPaise;
  const pour = (first?: string): void => {
    const ordered = [
      ...open.filter((invoice) => invoice.id === first),
      ...open.filter((invoice) => invoice.id !== first),
    ];
    for (const invoice of ordered) {
      const paid = Math.min(credit, invoice.availablePaise);
      invoice.availablePaise -= paid;
      credit -= paid;
      if (invoice.isDeposit) {
        held += paid;
      }
    }
  };
  for (const note of input.creditNotes) {
    credit += note.amountPaise;
    pour(note.invoiceId);
  }
  input.newInvoicesPaise.forEach((amountPaise, i) => {
    open.push({ id: `new-${i}`, availablePaise: amountPaise, isDeposit: false });
    pour();
  });
  pour();
  return { heldPaise: held, creditPaise: credit };
}
