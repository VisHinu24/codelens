/**
 * M2 static analysis: parse once, run every deterministic check, and return the
 * enriched manifest, findings (with evidence), and the artefacts for object storage.
 * Nothing from the project is executed.
 */
import { ProjectManifestSchema, type ProjectManifest } from '@codelens/shared';
import { isInside } from '../detect/packages';
import type { ProjectTree } from '../tree';
import { containsJsx, isAnalysableFile, parseCode } from './ast';
import { runNpmAudit, type AuditReport } from './audit';
import { extractApiCalls } from './api-calls';
import { extractEnvVars } from './env';
import { runEslint, type EslintReport } from './eslint';
import { FindingsBuilder } from './findings';
import { findClones, functionMetrics, normalisedTokens, type FunctionMetric } from './metrics';
import { detectTests, readmeQuality, type ReadmeReport } from './meta';
import { extractModels } from './models';
import { analyzeModule, ModuleIndex, type ModuleInfo } from './modules';
import { extractComponents, extractPages } from './react';
import { extractRoutes } from './routes';
import { checkWriteRouteAuth, scanCodePatterns, scanSecrets } from './security';

export { joinPaths, routeSegments } from './routes';
export { matchRoute, urlPattern } from './api-calls';
export { inferEnvType } from './env';
export { redact } from './security';
export type { EslintReport } from './eslint';
export type { AuditReport } from './audit';

export type StaticOptions = {
  /** Absolute folder the tree was loaded from (ESLint and npm audit run there). */
  projectDir: string;
  eslint?: boolean;
  audit?: boolean;
};

export type StaticReport = {
  durationMs: number;
  timings: Record<string, number>;
  files: { analysed: number; parseErrors: Array<{ file: string; error: string }>; skipped: number };
  counts: {
    routes: number;
    unmountedRoutes: number;
    unresolvedMounts: number;
    models: number;
    pages: number;
    components: number;
    apiCalls: number;
    apiCallsMatched: number;
    envVars: number;
    findings: Record<string, number>;
  };
  metrics: {
    linesOfCode: number;
    functions: number;
    avgComplexity: number;
    maxComplexity: number;
    complexFunctions: number;
    longFunctions: number;
    largeFiles: number;
    duplication: number;
  };
  eslint:
    | (Omit<EslintReport, 'rules'> & { topRules: Array<{ ruleId: string; count: number }> })
    | { skipped: string };
  audit: AuditReport;
  tests: ProjectManifest['tests'];
  readme: ReadmeReport;
  unresolvedMounts: Array<{ file: string; line?: number; target: string }>;
};

export type StaticResult = {
  manifest: ProjectManifest;
  findings: ReturnType<FindingsBuilder['findings']['slice']>;
  evidence: FindingsBuilder['evidence'];
  report: StaticReport;
  importGraph: Record<string, string[]>;
  functions: FunctionMetric[];
  clones: ReturnType<typeof findClones>['clones'];
  eslint?: EslintReport;
};

const COMPLEX = 15;
const VERY_COMPLEX = 25;
const LONG_FUNCTION = 80;
const LARGE_FILE = 500;

export async function analyzeProject(
  tree: ProjectTree,
  manifest: ProjectManifest,
  opts: StaticOptions,
): Promise<StaticResult> {
  const started = Date.now();
  const timings: Record<string, number> = {};
  const time = async <T>(name: string, fn: () => T | Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try {
      return await fn();
    } finally {
      timings[name] = Date.now() - t0;
    }
  };
  const fb = new FindingsBuilder({ module: 'M2', stage: 'static_analysis' });

  // 1. Parse
  const modules = new Map<string, ModuleInfo>();
  const parseErrors: StaticReport['files']['parseErrors'] = [];
  const lineCounts = new Map<string, number>();
  let skipped = 0;
  await time('parse', async () => {
    for (const file of tree.files) {
      if (!isInside(file, manifest.rootDir) || !isAnalysableFile(file)) continue;
      const code = await tree.read(file);
      if (code === null || code.length > 400 * 1024) {
        skipped++;
        continue;
      }
      const res = parseCode(file, code);
      if ('error' in res) {
        parseErrors.push({ file, error: res.error.slice(0, 200) });
        continue;
      }
      modules.set(file, analyzeModule(file, res.ast));
      lineCounts.set(file, code.split('\n').length);
    }
  });
  const index = new ModuleIndex(modules, tree.files);

  // 2. Which side each file belongs to
  const fe = manifest.frontend?.dir;
  const be = manifest.backend?.dir;
  const frontendFiles: string[] = [];
  const backendFiles: string[] = [];
  for (const [file, mod] of modules) {
    const inFe = fe !== undefined && isInside(file, fe);
    const inBe = be !== undefined && isInside(file, be);
    const looksFrontend = () =>
      /\.[jt]sx$/.test(file) ||
      [...mod.imports.values()].some((b) =>
        /^(react|react-dom|react-router|react-router-dom)(\/|$)/.test(b.source),
      ) ||
      containsJsx(mod.ast.program);
    const serverCode = [...mod.imports.values()].some((b) =>
      /^(express|mongoose|mongodb|http|https|socket.io)$/.test(b.source),
    );
    let side: 'fe' | 'be' | null = null;
    // Same folder (single package): files that import Express & co are server code, even with JSX (SSR).
    if (inFe && inBe)
      side =
        fe === be
          ? serverCode || !looksFrontend()
            ? 'be'
            : 'fe'
          : fe!.length > be!.length
            ? 'fe'
            : 'be';
    else if (inFe) side = 'fe';
    else if (inBe) side = 'be';
    else side = !serverCode && looksFrontend() ? 'fe' : 'be';
    (side === 'fe' ? frontendFiles : backendFiles).push(file);
  }

  // 3. Extraction
  const routeResult = await time('routes', () => extractRoutes(index, backendFiles));
  const models = await time('models', () => extractModels(index, backendFiles));
  const pages = await time('pages', () => extractPages(index, frontendFiles));
  const components = await time('components', () => extractComponents(index, frontendFiles));
  const apiCalls = await time('apiCalls', () =>
    extractApiCalls(index, frontendFiles, routeResult.routes),
  );
  const envVars = await time('env', () =>
    extractEnvVars({
      index,
      tree,
      backendFiles: new Set(backendFiles),
      frontendFiles: new Set(frontendFiles),
    }),
  );
  const importGraph = await time('importGraph', () => index.importGraph());

  // 4. Metrics + duplication
  const functions: FunctionMetric[] = [];
  const clonesResult = await time('metrics', () => {
    const vocab = new Map<string, number>();
    const tokenFiles: Array<{ file: string; tokens: ReturnType<typeof normalisedTokens> }> = [];
    for (const [file, mod] of modules) {
      functions.push(...functionMetrics(file, mod.ast));
      if (!/\.(test|spec)\./.test(file))
        tokenFiles.push({ file, tokens: normalisedTokens(mod.ast, vocab) });
    }
    return findClones(tokenFiles);
  });

  // 5. Security
  const deps = new Set(manifest.packages.flatMap((p) => [...p.dependencies, ...p.devDependencies]));
  await time('secrets', () => scanSecrets(tree, fb));
  await time('codePatterns', () => scanCodePatterns(index, backendFiles, deps, fb));
  checkWriteRouteAuth(
    routeResult.routes.filter((r) => r.mounted),
    fb,
  );

  // 6. ESLint
  let eslint: EslintReport | undefined;
  let eslintSkipped: string | undefined;
  if (opts.eslint !== false) {
    try {
      eslint = await time('eslint', () => runEslint(opts.projectDir, [...modules.keys()]));
    } catch (e) {
      eslintSkipped = `ESLint failed: ${(e as Error).message.slice(0, 200)}`;
    }
  } else eslintSkipped = 'disabled';

  // 7. npm audit
  const lockDirs = [...new Set([manifest.backend?.dir, manifest.frontend?.dir, manifest.rootDir])]
    .filter((d): d is string => !!d)
    .filter((d) => tree.has(d === '.' ? 'package-lock.json' : `${d}/package-lock.json`));
  const audit: AuditReport =
    opts.audit === false
      ? { status: 'skipped', reason: 'disabled', results: [] }
      : await time('audit', () => runNpmAudit(opts.projectDir, lockDirs));

  // 8. Tests + README
  const tests = detectTests(index, tree, manifest);
  const readme = await readmeQuality(tree, envVars);

  // --- Findings from metrics, tools and meta ---
  for (const f of functions
    .filter((f) => f.complexity > COMPLEX)
    .sort((a, b) => b.complexity - a.complexity)
    .slice(0, 20)) {
    fb.add({
      ruleId: 'complexity',
      category: 'code_quality',
      severity: f.complexity > VERY_COMPLEX ? 'medium' : 'low',
      title: `Complex function: ${f.name} (complexity ${f.complexity})`,
      detail: `${f.file}:${f.line} has cyclomatic complexity ${f.complexity} over ${f.lines} lines. Splitting it into smaller functions makes it easier to test and explain.`,
      evidence: [fb.file({ file: f.file, line: f.line, endLine: f.line + f.lines - 1 })],
    });
  }
  for (const f of functions
    .filter((f) => f.lines > LONG_FUNCTION)
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 10)) {
    fb.add({
      ruleId: 'long-function',
      category: 'code_quality',
      severity: 'low',
      title: `Long function: ${f.name} (${f.lines} lines)`,
      detail: `${f.file}:${f.line} is ${f.lines} lines long.`,
      evidence: [fb.file({ file: f.file, line: f.line, endLine: f.line + f.lines - 1 })],
    });
  }
  const largeFiles = [...lineCounts].filter(([, n]) => n > LARGE_FILE).sort((a, b) => b[1] - a[1]);
  for (const [file, n] of largeFiles.slice(0, 10)) {
    fb.add({
      ruleId: 'large-file',
      category: 'code_quality',
      severity: 'low',
      title: `Large file: ${file} (${n} lines)`,
      detail: `${file} has ${n} lines; large files usually mix several responsibilities.`,
      evidence: [fb.file({ file, line: 1, endLine: n })],
    });
  }
  for (const c of clonesResult.clones.slice(0, 15)) {
    fb.add({
      ruleId: 'duplication',
      category: 'code_quality',
      severity: 'low',
      title: `Duplicated code (${c.b.endLine - c.b.startLine + 1} lines)`,
      detail: `${c.b.file}:${c.b.startLine}-${c.b.endLine} repeats ${c.a.file}:${c.a.startLine}-${c.a.endLine} (${c.tokens} tokens).`,
      evidence: [
        fb.file({ file: c.a.file, line: c.a.startLine, endLine: c.a.endLine }),
        fb.file({ file: c.b.file, line: c.b.startLine, endLine: c.b.endLine }),
      ],
    });
  }
  if (eslint) {
    const toolEvidence = fb.tool('eslint', 'static/eslint.json');
    for (const rule of eslint.rules.slice(0, 25)) {
      fb.add({
        ruleId: `eslint-${rule.ruleId}`,
        category: 'code_quality',
        severity: rule.severity === 2 ? 'medium' : 'low',
        title: `ESLint ${rule.ruleId}: ${rule.count} occurrence(s)`,
        detail: rule.examples.map((e) => `${e.file}:${e.line} ${e.message}`).join('\n'),
        evidence: [
          toolEvidence,
          ...rule.examples.slice(0, 3).map((e) => fb.file({ file: e.file, line: e.line })),
        ],
      });
    }
  }
  if (audit.status === 'completed') {
    const auditEvidence = fb.tool('npm-audit', 'static/audit.json');
    for (const r of audit.results) {
      const pkgJson = r.dir === '.' ? 'package.json' : `${r.dir}/package.json`;
      const serious = r.vulnerabilities.filter(
        (v) => v.severity === 'critical' || v.severity === 'high',
      );
      for (const v of serious.slice(0, 15)) {
        fb.add({
          ruleId: `npm-audit-${v.name}`,
          category: 'security',
          severity: v.severity === 'critical' ? 'critical' : 'high',
          title: `Vulnerable dependency: ${v.name} (${v.severity})`,
          detail: `${v.name} ${v.range} in ${r.dir}: ${v.via.join('; ') || 'see npm audit'}.${v.fixAvailable ? ' A fix is available.' : ''}${v.isDirect ? '' : ' (indirect dependency)'}`,
          evidence: [auditEvidence, fb.file({ file: pkgJson })],
        });
      }
      const rest = r.vulnerabilities.length - serious.length;
      if (rest > 0) {
        fb.add({
          ruleId: `npm-audit-minor-${r.dir}`,
          category: 'security',
          severity: 'low',
          title: `${rest} moderate/low dependency vulnerabilities in ${r.dir}`,
          detail: r.vulnerabilities
            .filter((v) => v.severity !== 'critical' && v.severity !== 'high')
            .slice(0, 10)
            .map((v) => `${v.name} (${v.severity})`)
            .join(', '),
          evidence: [auditEvidence, fb.file({ file: pkgJson })],
        });
      }
    }
  }
  if (!readme.file) {
    const any = manifest.packages[0];
    fb.add({
      ruleId: 'no-readme',
      category: 'engineering',
      severity: 'medium',
      title: 'No README',
      detail: 'The project has no README, so there are no setup or run instructions.',
      evidence: [
        fb.file({
          file: any ? (any.dir === '.' ? 'package.json' : `${any.dir}/package.json`) : '.',
        }),
      ],
    });
  } else if (!readme.hasInstallSteps || !readme.hasRunSteps) {
    fb.add({
      ruleId: 'readme-missing-setup',
      category: 'engineering',
      severity: 'low',
      title: 'README lacks setup instructions',
      detail: `${readme.file} is missing ${[!readme.hasInstallSteps && 'install steps', !readme.hasRunSteps && 'run commands'].filter(Boolean).join(' and ')}.`,
      evidence: [fb.file({ file: readme.file, line: 1 })],
    });
  }
  if (readme.undocumentedEnv.length) {
    const first = envVars.find((e) => e.key === readme.undocumentedEnv[0]);
    fb.add({
      ruleId: readme.hasEnvExample ? 'env-undocumented' : 'no-env-example',
      category: 'engineering',
      severity: readme.hasEnvExample ? 'low' : 'medium',
      title: readme.hasEnvExample ? 'Environment variables not documented' : 'No .env.example',
      detail: `The backend reads ${readme.undocumentedEnv.length} variable(s) that aren't in a .env.example or the README: ${readme.undocumentedEnv.slice(0, 12).join(', ')}.`,
      evidence: [fb.file(first?.sources[0] ?? { file: '.' })],
    });
  }
  if (tests.testFiles.length === 0) {
    const any = manifest.packages.find((p) => p.role === 'backend') ?? manifest.packages[0];
    if (any) {
      fb.add({
        ruleId: 'no-tests',
        category: 'engineering',
        severity: 'low',
        title: 'No automated tests',
        detail: 'No test files were found.',
        evidence: [fb.file({ file: any.dir === '.' ? 'package.json' : `${any.dir}/package.json` })],
      });
    }
  }

  // --- Manifest + report ---
  const updated = ProjectManifestSchema.parse({
    ...manifest,
    routes: routeResult.routes,
    models,
    pages,
    components,
    apiCalls,
    envVars,
    tests,
  });

  const findings = fb.findings;
  const bySeverity: Record<string, number> = {};
  for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  const complexities = functions.map((f) => f.complexity);
  const report: StaticReport = {
    durationMs: Date.now() - started,
    timings,
    files: { analysed: modules.size, parseErrors: parseErrors.slice(0, 50), skipped },
    counts: {
      routes: routeResult.routes.length,
      unmountedRoutes: routeResult.routes.filter((r) => !r.mounted).length,
      unresolvedMounts: routeResult.unresolvedMounts.length,
      models: models.length,
      pages: pages.length,
      components: components.length,
      apiCalls: apiCalls.length,
      apiCallsMatched: apiCalls.filter((c) => c.routeId).length,
      envVars: envVars.length,
      findings: bySeverity,
    },
    metrics: {
      linesOfCode: [...lineCounts.values()].reduce((a, b) => a + b, 0),
      functions: functions.length,
      avgComplexity: complexities.length
        ? Math.round((complexities.reduce((a, b) => a + b, 0) / complexities.length) * 100) / 100
        : 0,
      maxComplexity: Math.max(0, ...complexities),
      complexFunctions: complexities.filter((c) => c > COMPLEX).length,
      longFunctions: functions.filter((f) => f.lines > LONG_FUNCTION).length,
      largeFiles: largeFiles.length,
      duplication: Math.round(clonesResult.percentage * 1000) / 1000,
    },
    eslint: eslint
      ? {
          filesLinted: eslint.filesLinted,
          errors: eslint.errors,
          warnings: eslint.warnings,
          parseErrors: eslint.parseErrors.slice(0, 20),
          topRules: eslint.rules.slice(0, 10).map((r) => ({ ruleId: r.ruleId, count: r.count })),
        }
      : { skipped: eslintSkipped ?? 'not run' },
    audit,
    tests,
    readme,
    unresolvedMounts: routeResult.unresolvedMounts.slice(0, 50),
  };
  report.durationMs = Date.now() - started;

  return {
    manifest: updated,
    findings,
    evidence: fb.evidence,
    report,
    importGraph,
    functions,
    clones: clonesResult.clones,
    eslint,
  };
}
