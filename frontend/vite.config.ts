import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, 'src') },
  },
  server: {
    port: 5173,
    proxy: {
      // Browser calls /api/health -> Vite forwards to the backend's /health.
      '/api': {
        target: 'http://localhost:4000',
        rewrite: (p) => p.replace(/^\/api/, ''),
      },
    },
  },
})
