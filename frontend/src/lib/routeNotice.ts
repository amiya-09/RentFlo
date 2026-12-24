// A short "done" message handed to the next page through the router, for an action that
// ends by leaving the page it started on (a building deleted, a building added):
//   navigate('/buildings', { state: { notice: 'Deleted Sunrise Apartments.' } })
// The next page reads it with noticeFrom(location.state).
export interface NoticeState {
  notice: string;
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
