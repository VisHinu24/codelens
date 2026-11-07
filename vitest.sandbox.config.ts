import { defineConfig } from 'vitest/config';

// Runs hostile code inside sandboxes; needs Docker + `npm run sandbox:images`.
export default defineConfig({
  test: {
    include: ['tests/sandbox/**/*.test.ts'],
    testTimeout: 240_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
