import { useSettings } from '@/api/settings';
import { formatDateTime } from '@/lib/dates';

// A timestamp in the Owner's time zone, which is in Settings. Until that is known it shows a
// dash rather than the browser's own time, which could be a different day.
export function DateTime({ iso }: { iso: string }) {
  const settings = useSettings();
  return (
    <time dateTime={iso}>
      {settings.data === undefined ? '—' : formatDateTime(iso, settings.data.timezone)}
    </time>
  );
}
