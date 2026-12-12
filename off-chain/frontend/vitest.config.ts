import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Dashboard tests (T16 / T17) run in **jsdom with a mocked `fetch`** — never
 * against a real API, preprod or a real browser. See the remediation report for
 * what that leaves outside the coverage of the original Chromium reproduction.
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    setupFiles: ['./src/test/setup.ts'],
    restoreMocks: true,
    css: false,
  },
});
