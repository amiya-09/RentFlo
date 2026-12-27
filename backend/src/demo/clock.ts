// The time, for the demo script only: it moves the clock to a past day, does what somebody would
// have done that day through the real API, and moves on. So every date, number and figure in the
// demo is the app's own, not one the script made up.
//
// A Proxy stands in front of the global Date and answers two things itself: `new Date()` without
// arguments, and Date.now(). Everything else is the real Date. Time keeps running, so what is
// done first is also stored first.

const RealDate = globalThis.Date;

export interface Clock {
  // Moves forward to this moment. Never back: a moment already passed changes nothing.
  goTo: (moment: Date) => void;
  restore: () => void;
}

export function startClock(at: Date): Clock {
  let aheadMs = at.getTime() - RealDate.now();
  const now = () => RealDate.now() + aheadMs;

  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget) as Date,
    get: (target, key) => (key === 'now' ? now : (Reflect.get(target, key) as unknown)),
  });

  return {
    goTo(moment) {
      aheadMs = Math.max(aheadMs, moment.getTime() - RealDate.now());
    },
    restore() {
      globalThis.Date = RealDate;
    },
  };
}
