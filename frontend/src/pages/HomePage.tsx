import { Link, useLocation } from 'react-router-dom';
import { useDashboard, type Dashboard } from '@/api/dashboard';
import { DoneNotice } from '@/components/DoneNotice';
import { LoadError } from '@/components/LoadError';
import { useAuth } from '@/lib/auth';
import { noticeFrom } from '@/lib/routeNotice';
import { HOME_COUNTS, unbilledText, type HomeCount } from './home/homeCounts';
import { EXPIRING_DAYS } from './leases/leaseViews';

// "Needs attention" (piece 51): what waits for the Owner, each count a link to the list it counts.
export default function HomePage() {
  const { state } = useAuth();
  const location = useLocation();
  const name = state.status === 'signedIn' ? state.user.name : '';
  const dashboard = useDashboard(EXPIRING_DAYS);

  return (
    <section className="space-y-6">
      <h1 className="text-xl font-semibold">Welcome, {name}</h1>
      <DoneNotice message={noticeFrom(location.state)} />
      {/* The error comes first: after a failed read there may still be an older answer, and an
          old count, like a 0 for one we couldn't read, would say something we don't know. */}
      {dashboard.isError ? (
        <LoadError
          what="what needs your attention"
          error={dashboard.error}
          onRetry={() => void dashboard.refetch()}
          retrying={dashboard.isFetching}
        />
      ) : dashboard.data === undefined ? (
        <p className="text-muted-foreground">Checking what needs your attention…</p>
      ) : (
        <Counts {...dashboard.data} />
      )}
    </section>
  );
}

function Counts({ counts, unbilledMonths }: Dashboard) {
  const waiting = HOME_COUNTS.filter(({ key }) => counts[key] > 0);
  const clear = HOME_COUNTS.filter(({ key }) => counts[key] === 0);
  return (
    <>
      <div className="space-y-3">
        <h2 className="font-medium">Needs attention</h2>
        {waiting.length === 0 ? (
          <p className="text-muted-foreground">Nothing needs you right now.</p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {waiting.map((item) => (
              <li key={item.key}>
                <CountCard
                  item={item}
                  count={counts[item.key]}
                  detail={item.key === 'rentUnbilled' ? unbilledText(unbilledMonths) : null}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
      {clear.length > 0 && (
        <div className="space-y-2">
          <h2 className="text-sm font-medium text-muted-foreground">Nothing waiting</h2>
          <ul className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
            {clear.map(({ key, to, many }) => (
              <li key={key}>
                <Link to={to} className="hover:underline">
                  0 {many}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

// The whole card is the link. Its name is the count and what it counts; the rest describes it.
function CountCard({
  item,
  count,
  detail,
}: {
  item: HomeCount;
  count: number;
  detail: string | null;
}) {
  const describedBy = `about-${item.key}`;
  return (
    <Link
      to={item.to}
      aria-label={`${count} ${count === 1 ? item.one : item.many}`}
      aria-describedby={describedBy}
      className="block h-full rounded-xl p-4 ring-1 ring-foreground/10 hover:bg-muted"
    >
      <span className="block text-3xl font-semibold tabular-nums">{count}</span>
      <span className="block font-medium">{count === 1 ? item.one : item.many}</span>
      <span id={describedBy} className="mt-1 block text-sm text-muted-foreground">
        {detail !== null && <span className="block text-foreground">{detail}</span>} {item.what}
      </span>
    </Link>
  );
}
