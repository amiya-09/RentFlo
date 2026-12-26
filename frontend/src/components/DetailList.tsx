import type { ReactNode } from 'react';

// A record's fields as "label: value" pairs, in a real description list. A field that isn't
// filled in (a null value) shows a dash, so the Owner sees what could be added; a null in place
// of a whole row leaves it out.
export function DetailList({ items }: { items: ([label: string, value: ReactNode] | null)[] }) {
  return (
    <dl className="grid max-w-2xl grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
      {items
        .filter((item) => item !== null)
        .map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="whitespace-pre-line">{value ?? '—'}</dd>
          </div>
        ))}
    </dl>
  );
}
