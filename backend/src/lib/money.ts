// Paise → "₹1,50,000" for messages the API writes itself (an error naming the most that can
// be credited). Amounts in responses stay integer paise; the frontend formats those.
//
// Hand-written rather than Intl.NumberFormat('en-IN'), for the same reason as the fixed
// month names in dates.ts: Intl's output comes from the ICU data inside Node, which can
// change between versions, and these strings are part of the API.
//
// Indian grouping: the last three digits, then pairs (lakh, crore). Paise are shown only
// when there are some. All integer arithmetic, so no floating-point rounding.
export function formatRupees(paise: number): string {
  const positive = Math.abs(paise);
  const rupees = String(Math.trunc(positive / 100));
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
