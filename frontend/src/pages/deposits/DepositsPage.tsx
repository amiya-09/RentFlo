import { Link, useSearchParams } from 'react-router-dom';
import { allItems } from '@/api/common';
import { useDeposits } from '@/api/deposits';
import { LoadError } from '@/components/LoadError';
import { LoadMore } from '@/components/LoadMore';
import { StatusBadge } from '@/components/StatusBadge';
import { ViewNav } from '@/components/ViewNav';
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
import { DEPOSIT_VIEWS } from './depositViews';

// GET /deposits, oldest first: the one that has waited longest is at the top.
export default function DepositsPage() {
  const [params] = useSearchParams();
  const view = DEPOSIT_VIEWS.find(({ name }) => name === params.get('view')) ?? DEPOSIT_VIEWS[0];
  const list = useDeposits('status' in view ? { status: view.status } : {});
  const deposits = allItems(list.data);

  return (
    <section className="space-y-4">
      <h1 className="text-xl font-semibold">Deposits</h1>
      <ViewNav
        label="Which deposits"
        views={DEPOSIT_VIEWS}
        current={view.name}
        hrefOf={(name) => (name === 'all' ? '/deposits' : `/deposits?view=${name}`)}
      />
      {list.data === undefined ? (
        list.isError ? (
          <LoadError
            what="the deposits"
            error={list.error}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        ) : (
          <p className="text-muted-foreground">Loading deposits…</p>
        )
      ) : deposits.length === 0 ? (
        <p className="text-muted-foreground">{view.empty}</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Flat</TableHead>
              <TableHead>Tenant</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Moved out</TableHead>
              <TableHead className="text-right">Held</TableHead>
              <TableHead className="text-right">Agreed</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {deposits.map((deposit) => (
              <TableRow key={deposit.id}>
                <TableCell>
                  <Link to={`/deposits/${deposit.id}`} className="font-medium underline">
                    {deposit.flat.number}, {deposit.building.name}
                  </Link>
                </TableCell>
                <TableCell>{deposit.primaryTenant?.name ?? '—'}</TableCell>
                <TableCell>
                  <StatusBadge kind="deposit" status={deposit.status} />
                </TableCell>
                <TableCell>
                  {deposit.lease.endedAt === null || deposit.lease.moveOutDate === null
                    ? '—'
                    : formatDate(deposit.lease.moveOutDate)}
                </TableCell>
                <TableCell className="text-right">{formatPaise(deposit.balancePaise)}</TableCell>
                <TableCell className="text-right">{formatPaise(deposit.requiredPaise)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <LoadMore {...list} />
    </section>
  );
}
