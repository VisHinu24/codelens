import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

// Runs hostile code inside sandboxes; needs Docker + `npm run sandbox:images`.
export default defineConfig({
  test: {
    include: ['tests/sandbox/**/*.test.ts'],
    // Same sandbox host as the worker (.env: SANDBOX_DOCKER, SANDBOX_RUNTIME), e.g. gVisor in WSL.
    env: loadEnv('', process.cwd(), ''),
    testTimeout: 240_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
