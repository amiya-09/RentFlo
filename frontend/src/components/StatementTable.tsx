import type { ReactNode } from 'react';
import type { RazorpayRefundInfo, RefundKind } from '@/api/refunds';
import { RefundState } from '@/components/RefundState';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDate } from '@/lib/dates';
import { formatPaise } from '@/lib/money';

export interface StatementRow {
  id: string;
  occurredOn: string;
  text: ReactNode;
  note: string | null;
  amountPaise: number; // signed
  balanceAfterPaise: number;
  undone: boolean;
  razorpay?: RazorpayRefundInfo;
  actions: { label: string; onClick: () => void }[];
}

// A deposit's or a credit's statement. The rows are in the order they were recorded, and the
// balance only adds up that way: a payment entered late has an earlier date than the row above it.
export function StatementTable({ rows, kind }: { rows: StatementRow[]; kind: RefundKind }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Day</TableHead>
          <TableHead>What happened</TableHead>
          <TableHead className="text-right">In or out</TableHead>
          <TableHead className="text-right">Left</TableHead>
          <TableHead>
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.id} className="align-top">
            <TableCell>{formatDate(row.occurredOn)}</TableCell>
            <TableCell className="max-w-96 space-y-1 whitespace-normal">
              <p>
                {row.text}
                {row.undone && ' (undone)'}
              </p>
              {row.note !== null && <p className="text-sm text-muted-foreground">{row.note}</p>}
              {row.razorpay !== undefined && <RefundState refund={row.razorpay} kind={kind} />}
            </TableCell>
            <TableCell className="text-right">
              {row.amountPaise > 0 ? '+' : '−'}
              {formatPaise(Math.abs(row.amountPaise))}
            </TableCell>
            <TableCell className="text-right">{formatPaise(row.balanceAfterPaise)}</TableCell>
            <TableCell>
              <div className="flex flex-wrap justify-end gap-1">
                {row.actions.map(({ label, onClick }) => (
                  <Button key={label} size="sm" variant="outline" onClick={onClick}>
                    {label}
                  </Button>
                ))}
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
