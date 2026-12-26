import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';

// A form's submit button. Disabled while the request is out, so a second click can't send a
// second request, and while a 429 or 503 says to wait (`waitSeconds`, from useRetryAfter),
// counting down on the button itself. `disabled` adds a form's own reason (nothing changed).
export function SubmitButton({
  pending,
  pendingText,
  waitSeconds = 0,
  disabled = false,
  destructive = false,
  children,
}: {
  pending: boolean;
  pendingText: string;
  waitSeconds?: number;
  disabled?: boolean;
  destructive?: boolean; // red, for what can't be undone
  children: ReactNode;
}) {
  return (
    <Button
      type="submit"
      variant={destructive ? 'destructive' : 'default'}
      disabled={disabled || pending || waitSeconds > 0}
    >
      {waitSeconds > 0 ? `Try again in ${waitSeconds} s` : pending ? pendingText : children}
    </Button>
  );
}
