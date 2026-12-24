import type { ReactNode } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';

// The message at the top of a form or dialog when a request was refused or got no answer:
// what applyApiError couldn't put under a field, or a refusal that isn't about a field
// (409 ARCHIVED, INVALID_STATUS…). Shows nothing for null. `children` is for an action that
// belongs to the message, such as "Check payment" after PAYMENT_IN_PROGRESS (piece 46).
export function FormErrorBanner({
  message,
  children,
}: {
  message: string | null;
  children?: ReactNode;
}) {
  if (message === null || message === '') {
    return null;
  }
  return (
    <Alert variant="destructive">
      <AlertDescription>{message}</AlertDescription>
      {children}
    </Alert>
  );
}
