import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['**/*.test.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'benchmark/workdir/**',
      '.claude/worktrees/**',
      '**/*.int.test.ts',
      'tests/sandbox/**',
    ],
  },
});
