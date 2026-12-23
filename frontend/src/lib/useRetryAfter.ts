import { useEffect, useState } from 'react';
import { ApiError } from './api';

// Seconds left before a refused request may be sent again: from the Retry-After of a 429
// (login limit, RATE_LIMITED) or a 503 (GATEWAY_BUSY), counting down to 0.
// 0 for any other error, or none. A form disables its button while this is above 0.
export function useRetryAfter(error: unknown): number {
  const initial = error instanceof ApiError ? (error.retryAfterSeconds ?? 0) : 0;
  const [secondsLeft, setSecondsLeft] = useState(initial);
  const [counting, setCounting] = useState(error);

  // A new error starts a new countdown. Done while rendering, not in an effect, so the first
  // render with the new error already shows its number (React's "adjusting state when a prop
  // changes"; an effect would show the old number for one frame first).
  if (error !== counting) {
    setCounting(error);
    setSecondsLeft(initial);
  }

  // Counted against a deadline on the clock, not by subtracting 1 per tick: browsers slow
  // timers down in background tabs, and a tab that comes back must show the real time left.
  useEffect(() => {
    if (initial <= 0) {
      return;
    }
    const deadline = Date.now() + initial * 1000;
    const timer = setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setSecondsLeft(left);
      if (left === 0) {
        clearInterval(timer);
      }
    }, 250);
    return () => clearInterval(timer);
  }, [error, initial]);

  return secondsLeft;
}
