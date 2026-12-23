import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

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
});
