import { defineConfig } from 'vitest/config';

/**
 * Off-chain component test configuration.
 *
 * Without this file Vitest's default `include` reaches into `frontend/`, and the
 * dashboard's tests then run under this component's **node** environment instead of
 * the `jsdom` one their own `frontend/vitest.config.ts` declares. `userEvent.setup()`
 * has no `document` there and every T16/T17 case fails for a reason that has nothing
 * to do with the code under test.
 *
 * `frontend/` is a separate component with its own suite (`npm test` there, wired into
 * this component's `just test`), per golden rule 4 in AGENTS.md: each component is
 * standalone and must succeed on its own.
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'dist/**', 'frontend/**'],
  },
});
