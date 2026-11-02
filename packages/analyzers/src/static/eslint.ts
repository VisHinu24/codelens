/**
 * ESLint with a fixed CodeLens ruleset. The project's own ESLint config, plugins and
 * inline `eslint-disable` comments are ignored: loading a config file would execute
 * the project's code, and every submission must be judged by the same rules.
 */
import js from '@eslint/js';
import { ESLint, type Linter } from 'eslint';
import globals from 'globals';
import { join } from 'node:path';
import tseslint from 'typescript-eslint';

const BASE_RULES: Linter.RulesRecord = {
  ...js.configs.recommended.rules,
  eqeqeq: ['warn', 'smart'],
  'no-var': 'warn',
  'prefer-const': 'warn',
  'no-unused-vars': ['warn', { args: 'none', ignoreRestSiblings: true, caughtErrors: 'none' }],
  'no-empty': 'warn',
  'no-useless-escape': 'off',
  'no-prototype-builtins': 'off',
};

const GLOBALS = { ...globals.node, ...globals.browser, ...globals.jest, ...globals.mocha };

export const CODELENS_ESLINT_CONFIG: Linter.Config[] = [
  {
    files: ['**/*.js', '**/*.jsx', '**/*.mjs', '**/*.cjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: GLOBALS,
    },
    rules: BASE_RULES,
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
    languageOptions: {
      parser: tseslint.parser as Linter.Parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: GLOBALS,
    },
    plugins: { '@typescript-eslint': tseslint.plugin as unknown as ESLint.Plugin },
    rules: {
      ...BASE_RULES,
      'no-undef': 'off', // TypeScript does this better
      'no-unused-vars': 'off',
      'no-redeclare': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { args: 'none', ignoreRestSiblings: true }],
    },
  },
];

export type EslintRuleSummary = {
  ruleId: string;
  /** 2 = error, 1 = warning */
  severity: 1 | 2;
  count: number;
  examples: Array<{ file: string; line: number; message: string }>;
};

export type EslintReport = {
  filesLinted: number;
  errors: number;
  warnings: number;
  parseErrors: Array<{ file: string; line: number; message: string }>;
  rules: EslintRuleSummary[];
};

const MAX_FILES = 3000;

export async function runEslint(projectDir: string, files: string[]): Promise<EslintReport> {
  const eslint = new ESLint({
    cwd: projectDir,
    overrideConfigFile: true,
    overrideConfig: CODELENS_ESLINT_CONFIG,
    allowInlineConfig: false,
    errorOnUnmatchedPattern: false,
    warnIgnored: false,
    cache: false,
  });
  const targets = files.slice(0, MAX_FILES).map((f) => join(projectDir, ...f.split('/')));
  const results = await eslint.lintFiles(targets);

  const rules = new Map<string, EslintRuleSummary>();
  const parseErrors: EslintReport['parseErrors'] = [];
  let errors = 0;
  let warnings = 0;
  for (const r of results) {
    const file = r.filePath
      .slice(projectDir.length + 1)
      .split(/[\\/]/)
      .join('/');
    for (const m of r.messages) {
      if (m.fatal || !m.ruleId) {
        parseErrors.push({ file, line: m.line ?? 0, message: m.message });
        continue;
      }
      if (m.severity === 2) errors++;
      else warnings++;
      const s = rules.get(m.ruleId) ?? {
        ruleId: m.ruleId,
        severity: m.severity,
        count: 0,
        examples: [],
      };
      s.count++;
      if (s.examples.length < 5) s.examples.push({ file, line: m.line, message: m.message });
      rules.set(m.ruleId, s);
    }
  }
  return {
    filesLinted: results.length,
    errors,
    warnings,
    parseErrors,
    rules: [...rules.values()].sort((a, b) => b.severity - a.severity || b.count - a.count),
  };
}
