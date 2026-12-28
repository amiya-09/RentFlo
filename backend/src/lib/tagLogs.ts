import { currentTraceId } from './requestContext.js';

// Puts the trace id in front of every log line that belongs to a request or a job (piece 80), so
// `grep <id>` finds all of them, the libraries' own lines included.
//
// By wrapping console in one place, called once by server.ts and worker.ts: seventy log calls that
// each had to remember the id would soon be sixty-nine.
export function tagLogs(): void {
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const print = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      const traceId = currentTraceId();
      print(...(traceId === null ? args : [`[${traceId}]`, ...args]));
    };
  }
}
