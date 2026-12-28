import { finishRefresh } from './session';

// Loads the page from the server again, at the address it's on now: a new document, with nothing
// left in memory from before (the cache, the access token, any script that was added). The
// router's `state` for the address survives, because the browser keeps it with the history entry.
// In a file of its own so tests can stand in for it: jsdom has no page loads.
export function reloadPage(): void {
  void finishRefresh().then(() => window.location.reload());
}
