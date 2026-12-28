import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
// From vitest/config rather than vite: the same function, but its type also knows the `test`
// block below, so a typo there is a type error.
import { defineConfig } from 'vitest/config';
import { CONTENT_SECURITY_POLICY } from './csp.ts';

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, 'src') },
  },
  server: {
    port: 5173,
    // Forward API calls to the backend with the path unchanged, so the browser and
    // Express see the same URL. That matters for the refresh cookie: its Path is
    // /api/v1/auth, which only matches if no prefix is stripped on the way.
    // Same-origin for the browser, so no CORS in local development.
    proxy: {
      '/api': 'http://localhost:4000',
      '/health': 'http://localhost:4000',
    },
  },
  // `npm run preview`: the built app, with the header it gets when deployed. Its proxy is the one above.
  preview: {
    port: 5173,
    strictPort: true, // the API only accepts this address: another port would refuse every login
    headers: { 'Content-Security-Policy': CONTENT_SECURITY_POLICY },
  },
  test: {
    // A browser-like DOM (document, window, fetch's Response) for component tests.
    environment: 'jsdom',
    // Adds jest-dom's matchers (toBeInTheDocument, …) and cleans the DOM after each test.
    setupFiles: ['./src/test/setup.ts'],
    // No test may reach a real server: tests stub `fetch` (src/test/mockApi.ts). Restoring
    // every stub after each test means one test's fake can't leak into the next.
    unstubGlobals: true,
    restoreMocks: true,
  },
});
