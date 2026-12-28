import { Badge } from '@/components/ui/badge';
import { styleOf, type StatusOf, type Tone } from './statusLabels';

// shadcn's Badge variants, one per tone: filled for "in force", grey for "waiting on
// something", outlined for "over", red for "went wrong".
const VARIANT = {
  current: 'default',
  waiting: 'secondary',
  finished: 'outline',
  problem: 'destructive',
} as const;

export function StatusBadge(props: StatusOf) {
  return <ToneBadge {...styleOf(props)} />;
}

// The badge itself, for a place with words of its own (the tenant portal's payments).
export function ToneBadge({ label, tone }: { label: string; tone: Tone }) {
  return <Badge variant={VARIANT[tone]}>{label}</Badge>;
}
