import type { ReactNode } from 'react';

// A record's fields as "label: value" pairs, in a real description list. A field that isn't
// filled in (null) shows a dash, so the Owner sees what could be added.
export function DetailList({ items }: { items: [label: string, value: ReactNode][] }) {
  return (
    <dl className="grid max-w-2xl grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
      {items.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="whitespace-pre-line">{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}
