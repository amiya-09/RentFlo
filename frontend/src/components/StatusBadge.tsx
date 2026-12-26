import { Badge } from '@/components/ui/badge';
import { styleOf, type StatusOf } from './statusLabels';

// shadcn's Badge variants, one per tone: filled for "in force", grey for "waiting on
// something", outlined for "over", red for "went wrong".
const VARIANT = {
  current: 'default',
  waiting: 'secondary',
  finished: 'outline',
  problem: 'destructive',
} as const;

export function StatusBadge(props: StatusOf) {
  const { label, tone } = styleOf(props);
  return <Badge variant={VARIANT[tone]}>{label}</Badge>;
}
