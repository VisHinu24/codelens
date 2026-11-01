import { defineConfig } from 'vitest/config';

// Needs the docker compose infra running (`npm run infra:up`).
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.int.test.ts'],
    setupFiles: ['tests/integration/setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
