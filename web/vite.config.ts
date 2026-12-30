import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { sentryVitePlugin } from '@sentry/vite-plugin';

export default defineConfig({
  plugins: [
    react(),
    // Source-map upload: only active when SENTRY_AUTH_TOKEN is set (CI/CD).
    // Never set in local dev — no token, no upload, no failure.
    sentryVitePlugin({
      org:     process.env.SENTRY_ORG     ?? '',
      project: process.env.SENTRY_PROJECT ?? 'timely-dashboard',
      authToken: process.env.SENTRY_AUTH_TOKEN ?? '',
      silent: !process.env.SENTRY_AUTH_TOKEN, // suppress warnings in dev
    }),
  ],
  build: {
    outDir: 'dist',
    sourcemap: true, // required for Sentry source-map upload
  },
  server: {
    port: 5173,
    proxy: {
      '/v1': {
        target: process.env.VITE_API_URL ?? 'http://localhost:5000',
        changeOrigin: true,
      },
    },
  },
});
