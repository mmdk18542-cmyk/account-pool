import { defineConfig } from 'vitest/config';

// Standalone config for the brain library (zero runtime deps, plain node).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts'],
  },
});
