/** P1 signals: automated tests present, and how useful the README is for setup. */
import type { ProjectManifest } from '@codelens/shared';
import type { ProjectTree } from '../tree';
import { walk, type t } from './ast';
import type { ModuleIndex } from './modules';

const TEST_FRAMEWORKS = [
  'jest',
  'vitest',
  'mocha',
  'jasmine',
  'ava',
  'tap',
  'chai',
  'supertest',
  'cypress',
  '@playwright/test',
  '@testing-library/react',
];
const TEST_FILE =
  /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(__tests__|tests?|cypress\/e2e|e2e)\/.+\.[cm]?[jt]sx?$/;

export function detectTests(index: ModuleIndex, tree: ProjectTree, manifest: ProjectManifest) {
  const deps = new Set(manifest.packages.flatMap((p) => [...p.dependencies, ...p.devDependencies]));
  const testFiles = tree.files.filter(
    (f) => TEST_FILE.test(f) && !/(^|\/)(fixtures?|mocks?)\//.test(f),
  );
  const frameworks = TEST_FRAMEWORKS.filter((f) => deps.has(f));
  if (deps.has('react-scripts') && testFiles.length && !frameworks.includes('jest'))
    frameworks.push('jest (react-scripts)');

  let testCases = 0;
  for (const f of testFiles) {
    const mod = index.modules.get(f);
    if (!mod) continue;
    walk(mod.ast.program, (n) => {
      if (n.type !== 'CallExpression') return;
      const c = n.callee as t.Node;
      const name =
        c.type === 'Identifier'
          ? c.name
          : c.type === 'MemberExpression' && c.object.type === 'Identifier'
            ? c.object.name
            : null;
      if (name === 'it' || name === 'test') testCases++;
    });
  }
  return { frameworks, testFiles: testFiles.slice(0, 500), testCases, ran: false };
}

export type ReadmeReport = {
  file: string | null;
  words: number;
  hasInstallSteps: boolean;
  hasRunSteps: boolean;
  mentionsEnv: boolean;
  hasEnvExample: boolean;
  envDocumented: number;
  envTotal: number;
  undocumentedEnv: string[];
};

export async function readmeQuality(
  tree: ProjectTree,
  envVars: ProjectManifest['envVars'],
): Promise<ReadmeReport> {
  const candidates = tree.files.filter((f) => /(^|\/)readme(\.md|\.txt|\.rst)?$/i.test(f));
  const file = candidates.sort((a, b) => a.split('/').length - b.split('/').length)[0] ?? null;
  const text = file ? ((await tree.read(file)) ?? '') : '';
  const backendEnv = envVars.filter(
    (e) => e.scope !== 'frontend' && e.sources.some((s) => /\.[cm]?[jt]sx?$/.test(s.file)),
  );
  const undocumented = backendEnv.filter((e) => !e.documented).map((e) => e.key);
  return {
    file,
    words: text.split(/\s+/).filter(Boolean).length,
    hasInstallSteps:
      /\b(npm|yarn|pnpm)\s+(i|install|ci)\b|getting started|installation|setup/i.test(text),
    hasRunSteps: /\b(npm|yarn|pnpm)\s+(run\s+)?(start|dev|server)\b|node\s+\S+\.js/i.test(text),
    mentionsEnv: /\.env|environment variable|env var/i.test(text),
    hasEnvExample: tree.files.some((f) =>
      /\.env\.(example|sample|template)$|(^|\/)(example|sample)\.env$/i.test(f),
    ),
    envDocumented: backendEnv.length - undocumented.length,
    envTotal: backendEnv.length,
    undocumentedEnv: undocumented,
  };
}
