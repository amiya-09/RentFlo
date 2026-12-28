import { useEffect, useRef, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import type { PayMessage } from './payText';

const TONE = {
  good: 'border-green-300 bg-green-50 dark:bg-green-950/30',
  wait: 'border-amber-300 bg-amber-50 dark:bg-amber-950/30',
  bad: 'border-destructive/50 bg-destructive/5',
} as const;

// What came of paying. It takes the focus when it appears: Razorpay's window has just gone, and the
// button that opened it may be gone too, so a keyboard or a screen reader would be nowhere.
// Give it a `key` that changes with the message, so a new one is a new notice.
export function PayNotice({
  message,
  tone,
  children,
}: {
  message: PayMessage;
  tone: keyof typeof TONE;
  children?: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className={cn('grid gap-2 rounded-lg border p-4', TONE[tone])}>
      <h2 ref={heading} tabIndex={-1} className="font-medium break-words outline-none">
        {message.title}
      </h2>
      {message.text !== '' && <p className="text-sm break-words">{message.text}</p>}
      <div className="flex flex-wrap gap-2 pt-1 empty:hidden">{children}</div>
    </section>
  );
}
