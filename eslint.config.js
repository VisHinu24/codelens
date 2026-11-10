import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      'benchmark/workdir/**',
      // Other Claude Code sessions' worktrees (their own checkout of this repo).
      '.claude/worktrees/**',
      // Student-style projects the boot tests run (one is broken on purpose).
      'tests/sandbox/fixtures/boot/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    // Plain CommonJS that runs inside the sandbox (watcher) or is deliberately hostile (fixtures).
    files: [
      'infra/sandbox/**/*.cjs',
      'packages/runtime/shim/**/*.cjs',
      'packages/runtime/src/__fixtures__/**/*.cjs',
      'tests/sandbox/fixtures/**/*.js',
    ],
    languageOptions: { sourceType: 'commonjs', globals: globals.node },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-redeclare': 'off',
    },
  },
  prettier,
);
