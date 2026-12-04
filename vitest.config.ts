import { defineConfig } from 'vitest/config';

// Test config lives here (not in vite.config.ts) because vitest
// resolves its own Vite types. Core-logic tests run in a plain
// node environment and need no Vite plugins.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
  },
});
