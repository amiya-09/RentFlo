import type { ReactNode } from 'react';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';

export interface StatementCard {
  id: string;
  occurredOn: string;
  text: string;
  note: string | null;
  amountPaise: number; // signed
  balanceAfterPaise: number;
  more: ReactNode; // a link or a download that belongs to the row
}

// A deposit's or a credit's statement on a phone. The rows stay in the order they came: the
// balance only adds up that way (api/myStatements.ts).
export function StatementCards({ rows, label }: { rows: StatementCard[]; label: string }) {
  return (
    <ul aria-label={label} className="divide-y rounded-xl px-4 ring-1 ring-foreground/10">
      {rows.map((row) => (
        <li key={row.id} className="space-y-1 py-3">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="break-words">{row.text}</p>
              <p className="text-sm text-muted-foreground">{formatDate(row.occurredOn)}</p>
            </div>
            <div className="shrink-0 text-right">
              <p className="font-medium tabular-nums">
                {row.amountPaise > 0 ? '+' : '−'}
                {formatPaise(Math.abs(row.amountPaise))}
              </p>
              <p className="text-sm text-muted-foreground tabular-nums">
                {formatPaise(row.balanceAfterPaise)} left
              </p>
            </div>
          </div>
          {row.note !== null && <p className="text-sm break-words">{row.note}</p>}
          {row.more}
        </li>
      ))}
    </ul>
  );
}
