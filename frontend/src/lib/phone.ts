import { z } from 'zod';

// Indian mobile numbers, as the backend checks and stores them: "+91" and 10 digits, typed
// with or without the +91, a leading 0, spaces or dashes.
const MOBILE = /^(?:\+91|91|0)?[6-9]\d{9}$/;

// May be left blank (null).
export const optionalMobileSchema = z.string().transform((text, ctx) => {
  const compact = text.replace(/[\s-]/g, '');
  if (compact === '') {
    return null;
  }
  if (!MOBILE.test(compact)) {
    ctx.addIssue({ code: 'custom', message: 'Enter a 10-digit Indian mobile number.' });
    return z.NEVER;
  }
  return `+91${compact.slice(-10)}`;
});

// "+919876543210" → "+91 98765 43210". Anything else is shown as it is.
export function formatPhone(phone: string): string {
  return phone.replace(/^\+91(\d{5})(\d{5})$/, '+91 $1 $2');
}
