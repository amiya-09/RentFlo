// Money in the browser. The API sends and takes integer paise (ARCHITECTURE §1 "Money");
// people read and type rupees. Every conversion here is integer or string arithmetic:
// 0.29 * 100 is 28.999999999999996 in floating point, so rupees are never multiplied.

// The largest amount one API field takes: Int32 max, ₹2,14,74,836.47 (Postgres `integer`).
export const MAX_PAISE = 2_147_483_647;

// Paise → "₹1,50,000", or "₹1,500.50" when there are paise; "-₹500" below zero.
// The same text as the backend's formatRupees (src/lib/money.ts there), so an amount on a
// page and the same amount inside a server message look identical. Hand-written rather than
// Intl.NumberFormat('en-IN'), whose output depends on the browser's locale data.
export function formatPaise(paise: number): string {
  // An amount that isn't whole paise is a bug upstream. Showing a rounded guess would hide it.
  if (!Number.isSafeInteger(paise)) {
    throw new Error(`Not an amount in paise: ${paise}`);
  }
  const positive = Math.abs(paise);
  const rupees = String(Math.trunc(positive / 100));
  // Indian grouping: the last three digits, then pairs (lakh, crore).
  let grouped = rupees.slice(-3);
  let rest = rupees.slice(0, -3);
  while (rest !== '') {
    grouped = `${rest.slice(-2)},${grouped}`;
    rest = rest.slice(0, -2);
  }
  const fraction = positive % 100;
  const decimals = fraction === 0 ? '' : `.${String(fraction).padStart(2, '0')}`;
  return `${paise < 0 ? '-' : ''}₹${grouped}${decimals}`;
}

// The result of reading what someone typed. A discriminated union: `ok` is the
// discriminant, so after `if (result.ok)` TypeScript knows `paise` exists, and in the
// else branch that `message` does. A form shows `message` under the input.
export type ParsedPaise = { ok: true; paise: number } | { ok: false; message: string };

const AMOUNT = /^(\d+(?:,\d+)*)(?:\.(\d+))?$/;

// What someone typed in rupees → paise. Accepts "15000", "15,000", "1,50,000.5", "₹ 15,000"
// and surrounding spaces. Zero is accepted here; whether a field allows it is the form's rule.
export function parseRupeesToPaise(input: string): ParsedPaise {
  const text = input.trim().replace(/^₹\s*/, '');
  if (text === '') {
    return { ok: false, message: 'Enter an amount.' };
  }
  const match = AMOUNT.exec(text);
  if (match === null) {
    return { ok: false, message: 'Enter an amount in rupees, like 15,000 or 15,000.50.' };
  }
  // match[1] always exists when the pattern matched; `?? ''` satisfies the type checker,
  // which can't know that (noUncheckedIndexedAccess).
  const whole = (match[1] ?? '').replaceAll(',', '').replace(/^0+(?=\d)/, '');
  const fraction = match[2] ?? '';
  if (fraction.length > 2) {
    return { ok: false, message: 'Use at most 2 digits after the decimal point.' };
  }
  const tooLarge = { ok: false, message: `The most is ${formatPaise(MAX_PAISE)}.` } as const;
  // Over 8 digits of rupees is above the limit anyway; checking the length first keeps a
  // 30-digit paste away from Number, which can't hold it exactly.
  if (whole.length > 8) {
    return tooLarge;
  }
  const paise = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (paise > MAX_PAISE) {
    return tooLarge;
  }
  return { ok: true, paise };
}

// Paise → what an input shows when a form opens with an amount: "15000" or "15000.50".
// No grouping, so the person can edit it without stepping over commas.
export function paiseToRupeesInput(paise: number): string {
  return formatPaise(paise).replace('₹', '').replaceAll(',', '');
}
