// A line for work that keeps the whole process busy (piece 84): one at a time, the others wait their
// turn, first come first served. Knows nothing about reports; reports.controller.ts uses it.
//
// In memory, because what it protects is this process's one thread. Two API processes would each
// have a line of their own, and a thread of their own.

export interface LineLimits {
  waiting: number; // how many may wait, besides the one being worked on
  waitMs: number; // how long for
  workMs: number; // how long one may take, before the next gets its turn
}

// Why somebody didn't get what they came for.
type Reason =
  | 'FULL' // too many were waiting already
  | 'WAITED' // their turn didn't come in time
  | 'TOO_LONG' // their turn came, and the work didn't finish in time
  | 'LEFT'; // they hung up

export class LineError extends Error {
  constructor(readonly reason: Reason) {
    super(`Not done: ${reason}`);
    this.name = 'LineError';
  }
}

export interface Line {
  // Runs `work` when its turn comes. `left` is aborted when whoever asked has gone.
  run<T>(work: () => Promise<T>, left: AbortSignal): Promise<T>;
}

export function createLine({ waiting, waitMs, workMs }: LineLimits): Line {
  let busy = false;
  // Each entry gives one waiting call its turn.
  const line: (() => void)[] = [];

  async function myTurn(left: AbortSignal): Promise<void> {
    if (left.aborted) throw new LineError('LEFT');
    if (!busy) {
      busy = true;
      return;
    }
    if (line.length >= waiting) throw new LineError('FULL');
    await new Promise<void>((resolve, reject) => {
      const stopWaiting = () => {
        clearTimeout(timer);
        left.removeEventListener('abort', hungUp);
      };
      const leave = (reason: Reason) => {
        stopWaiting();
        line.splice(line.indexOf(turn), 1);
        reject(new LineError(reason));
      };
      const turn = () => {
        stopWaiting();
        resolve();
      };
      const hungUp = () => leave('LEFT');
      const timer = setTimeout(() => leave('WAITED'), waitMs);
      left.addEventListener('abort', hungUp);
      line.push(turn);
    });
  }

  // `busy` stays true when somebody is waiting: the turn goes from one to the next, so a new call
  // can't slip in between.
  function next(): void {
    const turn = line.shift();
    if (turn === undefined) busy = false;
    else turn();
  }

  return {
    async run(work, left) {
      await myTurn(left);
      try {
        return await within(workMs, work);
      } finally {
        // Done, failed or taking too long: whichever it was, the next one starts.
        next();
      }
    },
  };
}

// Work can't be stopped from outside, only left behind: if it finishes later, nobody looks.
async function within<T>(ms: number, work: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new LineError('TOO_LONG')), ms);
  });
  try {
    return await Promise.race([work(), tooLong]);
  } finally {
    clearTimeout(timer);
  }
}
