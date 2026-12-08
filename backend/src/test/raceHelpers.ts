import { wait } from './propertyHelpers.js';

// Helpers for the race tests in the lease test files. (Older test files still have their
// own copies; moving them here is a later refactor.)

// Wraps a request so a test can ask "has it answered yet?" without awaiting it.
export function track<T>(req: PromiseLike<T>) {
  let done = false;
  const promise = Promise.resolve(req).then((value) => {
    done = true;
    return value;
  });
  return { promise, isDone: () => done };
}

// Pauses the next call of `spy` for `ms` right after the real lock has been taken.
// Resolves once the lock is held, so the test can start the competing request.
export function pauseAfter<A extends unknown[], R>(
  spy: { mockImplementationOnce: (fn: (...args: A) => Promise<R>) => unknown },
  real: (...args: A) => Promise<R>,
  ms = 500,
): Promise<void> {
  let reached!: () => void;
  const locked = new Promise<void>((resolve) => (reached = resolve));
  spy.mockImplementationOnce(async (...args: A) => {
    const result = await real(...args);
    reached();
    await wait(ms);
    return result;
  });
  return locked;
}
