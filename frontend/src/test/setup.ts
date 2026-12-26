// Runs before every test file (vite.config.ts `setupFiles`).
import '@testing-library/jest-dom/vitest'; // toBeInTheDocument, toHaveTextContent, … on expect
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Testing Library removes what a test rendered by itself only when Vitest's globals are on;
// they're off here (tests import describe/it/expect), so it's done explicitly.
afterEach(() => {
  cleanup();
  sessionStorage.clear(); // request ids of forms one test left unfinished (useRequestId)
});
