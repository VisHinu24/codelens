/**
 * M2 static analysis: parse once, run every deterministic check, and return the
 * enriched manifest, findings (with evidence), and the artefacts for object storage.
 * Nothing from the project is executed.
 */
import {
  allDependencies,
  FindingsBuilder,
  ProjectManifestSchema,
  type ProjectManifest,
} from '@codelens/shared';
import { isInside } from '../detect/packages';
import type { ProjectTree } from '../tree';
import { containsJsx, isAnalysableFile, parseCode } from './ast';
import { runNpmAudit, type AuditReport } from './audit';
import { extractApiCalls } from './api-calls';
import { extractEnvVars } from './env';
import { runEslint, type EslintReport } from './eslint';
import { findClones, functionMetrics, normalisedTokens, type FunctionMetric } from './metrics';
import {
  COMPLEX,
  LARGE_FILE,
  LONG_FUNCTION,
  metaFindings,
  qualityFindings,
  toolFindings,
} from './findings-rules';
import { detectTests, readmeQuality, type ReadmeReport } from './meta';
import { extractModels } from './models';
import { analyzeModule, ModuleIndex, type ModuleInfo } from './modules';
import { extractComponents, extractPages } from './react';
import { extractRoutes } from './routes';
import { checkWriteRouteAuth, scanCodePatterns, scanSecrets } from './security';

export { joinPaths, routeSegments } from './routes';
export { matchRoute, urlPattern } from './api-calls';
export { inferEnvType } from './env';
export { maskSecret } from './security';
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

/** Parses every analysable file under the project root (huge or unreadable files are skipped). */
async function parseFiles(tree: ProjectTree, manifest: ProjectManifest) {
  const modules = new Map<string, ModuleInfo>();
  const parseErrors: StaticReport['files']['parseErrors'] = [];
  const lineCounts = new Map<string, number>();
  let skipped = 0;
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
  return { modules, parseErrors, lineCounts, skipped };
}

/** Sorts files into frontend and backend: by package folder first, then by what they import. */
function splitSides(modules: Map<string, ModuleInfo>, manifest: ProjectManifest) {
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
  return { frontendFiles, backendFiles };
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

function metricsSummary(
  functions: FunctionMetric[],
  lineCounts: Map<string, number>,
  largeFiles: number,
  duplication: number,
): StaticReport['metrics'] {
  const complexities = functions.map((f) => f.complexity);
  return {
    linesOfCode: [...lineCounts.values()].reduce((a, b) => a + b, 0),
    functions: functions.length,
    avgComplexity: complexities.length
      ? round(complexities.reduce((a, b) => a + b, 0) / complexities.length, 2)
      : 0,
    maxComplexity: Math.max(0, ...complexities),
    complexFunctions: complexities.filter((c) => c > COMPLEX).length,
    longFunctions: functions.filter((f) => f.lines > LONG_FUNCTION).length,
    largeFiles,
    duplication: round(duplication, 3),
  };
}

const eslintSummary = (eslint: EslintReport) => ({
  filesLinted: eslint.filesLinted,
  errors: eslint.errors,
  warnings: eslint.warnings,
  parseErrors: eslint.parseErrors.slice(0, 20),
  topRules: eslint.rules.slice(0, 10).map((r) => ({ ruleId: r.ruleId, count: r.count })),
});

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
  const { modules, parseErrors, lineCounts, skipped } = await time('parse', () =>
    parseFiles(tree, manifest),
  );
  const index = new ModuleIndex(modules, tree.files);

  // 2. Which side each file belongs to
  const { frontendFiles, backendFiles } = splitSides(modules, manifest);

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
  const deps = allDependencies(manifest);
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
  const largeFiles = [...lineCounts].filter(([, n]) => n > LARGE_FILE).sort((a, b) => b[1] - a[1]);
  qualityFindings(fb, functions, largeFiles, clonesResult.clones);
  toolFindings(fb, eslint, audit);
  metaFindings(fb, manifest, readme, envVars, tests);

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
    metrics: metricsSummary(functions, lineCounts, largeFiles.length, clonesResult.percentage),
    eslint: eslint ? eslintSummary(eslint) : { skipped: eslintSkipped ?? 'not run' },
    audit,
    tests,
    readme,
    unresolvedMounts: routeResult.unresolvedMounts.slice(0, 50),
  };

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
