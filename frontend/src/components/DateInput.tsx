import type { ComponentProps } from 'react';
import { Input } from '@/components/ui/input';

// A calendar day. The browser's own date picker: it shows the day in the person's format
// (23/12/2026 in India) but its value is always "YYYY-MM-DD", exactly what the API takes,
// so the form never turns it into a Date and no time zone can shift it (lib/dates.ts).
// Blank is "". Used with register() and isoDateSchema (lib/forms.ts); `min` and `max` take
// "YYYY-MM-DD" too.
export function DateInput(props: Omit<ComponentProps<'input'>, 'type'>) {
  return <Input {...props} type="date" />;
}
