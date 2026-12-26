import type { Warning } from '@/api/common';

// A short "done" message handed to the next page through the router, for an action that
// ends by leaving the page it started on (a building deleted, a building added):
//   navigate('/buildings', { state: { notice: 'Deleted Sunrise Apartments.' } })
// The next page reads it with noticeFrom(location.state).
export interface NoticeState {
  notice: string;
  warnings?: Warning[]; // the write's advice, for the page it leads to
}

// The router types `location.state` as `unknown`: anything could have been put there,
// including by another page or an older version of the app. So it's checked, not assumed.
// `'notice' in state` lets TypeScript read `state.notice`; `typeof … === 'string'` makes it
// a string.
export function noticeFrom(state: unknown): string | null {
  if (
    typeof state === 'object' &&
    state !== null &&
    'notice' in state &&
    typeof state.notice === 'string'
  ) {
    return state.notice;
  }
  return null;
}

// The warnings handed over with it, or none.
export function warningsFrom(state: unknown): Warning[] {
  if (
    typeof state === 'object' &&
    state !== null &&
    'warnings' in state &&
    Array.isArray(state.warnings)
  ) {
    return state.warnings.filter(isWarning);
  }
  return [];
}

function isWarning(value: unknown): value is Warning {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    typeof value.code === 'string' &&
    'message' in value &&
    typeof value.message === 'string'
  );
}
