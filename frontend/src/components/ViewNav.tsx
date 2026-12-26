import { Link } from 'react-router-dom';
import { cn } from '@/lib/utils';

// The tabs above a list with several views, each a link, so the dashboard can point at one.
export function ViewNav({
  label,
  views,
  current,
  hrefOf,
}: {
  label: string;
  views: readonly { name: string; label: string }[];
  current: string;
  hrefOf: (name: string) => string;
}) {
  return (
    <nav aria-label={label} className="flex flex-wrap gap-1">
      {views.map((view) => (
        <Link
          key={view.name}
          to={hrefOf(view.name)}
          aria-current={view.name === current ? 'page' : undefined}
          className={cn(
            'rounded-lg px-3 py-1.5 text-sm hover:bg-muted',
            view.name === current && 'bg-muted font-medium',
          )}
        >
          {view.label}
        </Link>
      ))}
    </nav>
  );
}
