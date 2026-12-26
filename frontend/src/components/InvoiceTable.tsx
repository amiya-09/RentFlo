import { Link } from 'react-router-dom';
import type { InvoiceListItem } from '@/api/invoices';
import { StatusBadge } from '@/components/StatusBadge';
import { Badge } from '@/components/ui/badge';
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
import { invoiceFor } from '@/pages/invoices/invoiceText';

// Invoices in the invoices list ("all") and on a lease's page ("lease"), which already says
// whose they are and for which flat.
export function InvoiceTable({
  invoices,
  show,
}: {
  invoices: InvoiceListItem[];
  show: 'all' | 'lease';
}) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Number</TableHead>
          <TableHead>For</TableHead>
          {show === 'all' && <TableHead>Flat</TableHead>}
          {show === 'all' && <TableHead>Billed to</TableHead>}
          <TableHead>Due</TableHead>
          <TableHead>Status</TableHead>
          <TableHead className="text-right">Amount</TableHead>
          <TableHead className="text-right">Still owed</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {invoices.map((invoice) => (
          <TableRow key={invoice.id}>
            <TableCell>
              <Link to={`/invoices/${invoice.id}`} className="font-medium underline">
                {invoice.number}
              </Link>
            </TableCell>
            <TableCell>{invoiceFor(invoice)}</TableCell>
            {show === 'all' && (
              <TableCell className="whitespace-normal">
                <Link to={`/leases/${invoice.lease.id}`} className="underline">
                  {invoice.flat.number}, {invoice.building.name}
                </Link>
              </TableCell>
            )}
            {show === 'all' && (
              <TableCell>
                {invoice.billTo === null ? (
                  '—'
                ) : (
                  <Link to={`/tenants/${invoice.billTo.id}`} className="underline">
                    {invoice.billTo.name}
                  </Link>
                )}
              </TableCell>
            )}
            <TableCell>{formatDate(invoice.dueDate)}</TableCell>
            <TableCell>
              <StatusBadge kind="invoice" status={invoice.status} />
              {invoice.overdue && (
                <Badge variant="destructive" className="ml-1">
                  Overdue
                </Badge>
              )}
            </TableCell>
            <TableCell className="text-right">{formatPaise(invoice.totalPaise)}</TableCell>
            <TableCell className="text-right">{formatPaise(invoice.balancePaise)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
