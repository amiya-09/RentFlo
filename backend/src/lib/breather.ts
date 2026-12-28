import { setImmediate as letOthersIn } from 'node:timers/promises';

// Long work that never waits for anything keeps this process's one thread, and every other request
// stands still until it's done. Called between two steps of such work, a breather lets the
// requests that came in meanwhile go first, but only once `everyMs` have passed: giving the thread
// away after every step would cost more than the steps.
//
// setImmediate and not Promise.resolve(): a resolved promise goes on before Node looks at the
// network at all.
export function createBreather(everyMs: number): () => Promise<void> | undefined {
  let since = performance.now();
  return () => {
    if (performance.now() - since < everyMs) return undefined;
    return letOthersIn().then(() => {
      since = performance.now();
    });
  };
}
