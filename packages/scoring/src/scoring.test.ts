import type { ProjectManifest } from '@codelens/shared';
import { describe, expect, it } from 'vitest';
import {
  bandOf,
  combine,
  DEFAULT_RUBRIC_INPUT,
  NOT_RUNNING_CAP,
  UNMEASURED_CAP,
  redFlags,
  scoreProject,
  understanding,
  weightsProblem,
  type CategoryResult,
  type ScoringFinding,
  type ScoringInput,
  type StoredCategory,
} from './index';

const route = (
  id: string,
  method: ProjectManifest['routes'][number]['method'],
  path: string,
  inline = false,
  mounted = true,
) => ({
  id,
  method,
  path,
  middleware: [],
  handler: { file: inline ? 'server/routes/items.js' : 'server/controllers/items.js', line: 3 },
  declaredAt: { file: 'server/routes/items.js', line: 2 },
  mounted,
});

const manifest = {
  schemaVersion: 1,
  source: { type: 'url', repoUrl: 'https://github.com/x/y' },
  supported: true,
  rootDir: '.',
  unsupportedReasons: [],
  layout: 'split_folders',
  packageManager: { name: 'npm', lockfile: 'package-lock.json', source: 'lockfile' },
  node: { version: '20', source: 'default' },
  packages: [
    {
      dir: 'client',
      role: 'frontend',
      scripts: { dev: 'vite' },
      dependencies: [],
      devDependencies: [],
    },
    {
      dir: 'server',
      role: 'backend',
      scripts: { start: 'node server.js' },
      dependencies: [],
      devDependencies: [],
    },
  ],
  frontend: { dir: 'client', tool: 'vite', language: 'js' },
  backend: { dir: 'server', entryFile: 'server/server.js', language: 'js', mongo: 'mongoose' },
  stats: { fileCount: 40, totalBytes: 50_000, ignoredDirs: [] },
  git: {
    commitCount: 24,
    authorCount: 1,
    topAuthors: [{ name: 'a', commits: 24 }],
    firstCommitAt: '2026-09-01T00:00:00.000Z',
    lastCommitAt: '2026-10-01T00:00:00.000Z',
    spanDays: 30,
    totalInsertions: 4000,
    largestCommitShare: 0.2,
    lastDayShare: 0.05,
    flags: [],
    truncated: false,
  },
  notes: [],
  envVars: [
    {
      key: 'MONGO_URI',
      inferredType: 'mongo_uri',
      sources: [],
      documented: true,
      scope: 'backend',
    },
  ],
  routes: [route('r1', 'GET', '/api/items'), route('r2', 'POST', '/api/items')],
  apiCalls: [
    {
      id: 'c1',
      method: 'GET',
      path: '/api/items',
      partial: false,
      location: { file: 'client/src/api/items.js', line: 2 },
      routeId: 'r1',
    },
  ],
  components: [],
  tests: {
    frameworks: ['jest'],
    testFiles: ['server/tests/items.test.js'],
    testCases: 12,
    ran: false,
  },
  models: [
    { id: 'm1', name: 'Item', fields: [], location: { file: 'server/models/Item.js', line: 1 } },
  ],
  pages: [],
} as unknown as ProjectManifest;

const layers = [
  { layer: 'page', label: '', side: 'frontend', files: ['client/src/pages/Home.jsx'] },
  { layer: 'component', label: '', side: 'frontend', files: ['client/src/components/Nav.jsx'] },
  { layer: 'api_client', label: '', side: 'frontend', files: ['client/src/api/items.js'] },
  { layer: 'route', label: '', side: 'backend', files: ['server/routes/items.js'] },
  { layer: 'controller', label: '', side: 'backend', files: ['server/controllers/items.js'] },
  { layer: 'model', label: '', side: 'backend', files: ['server/models/Item.js'] },
  { layer: 'config', label: '', side: 'backend', files: ['server/config/db.js'] },
] as NonNullable<ScoringInput['architecture']>['layers'];

const finding = (
  id: string,
  severity: ScoringFinding['severity'],
  ruleId: string | null,
  title = ruleId ?? id,
  extra: Partial<ScoringFinding> = {},
): ScoringFinding => ({
  id,
  module: 'M2',
  category: 'security',
  severity,
  title,
  ruleId,
  source: 'deterministic',
  ...extra,
});

function input(over: Partial<ScoringInput> = {}): ScoringInput {
  return {
    manifest,
    static: {
      metrics: { largeFiles: 0 },
      readme: {
        file: 'README.md',
        hasInstallSteps: true,
        hasRunSteps: true,
        mentionsEnv: true,
        hasEnvExample: true,
        envDocumented: 1,
        envTotal: 1,
      },
    },
    architecture: { layers },
    setup: {
      ok: true,
      targets: [
        { dir: 'client', ok: true, rung: 'lockfile', lockfile: 'package-lock.json' },
        { dir: 'server', ok: true, rung: 'lockfile', lockfile: 'package-lock.json' },
      ],
      fixes: [],
    },
    run: {
      status: 'running',
      label: 'Running',
      causes: [],
      boot: { tier: 1, label: 'Started without a .env file' },
      backend: { health: { ok: true } },
      frontend: { health: { ok: true } },
    },
    api: { executed: true, summary: { routes: 2, pass: 2, fail: 0, notExecuted: 0 } },
    features: [{ name: 'Items', status: 'worked' }],
    findings: [],
    artefacts: { manifest: 'o/e/manifest.json', run: 'o/e/runtime/run.json' },
    ...over,
  };
}

const byCat = (rs: CategoryResult[]) => Object.fromEntries(rs.map((r) => [r.category, r]));
const stored = (rs: CategoryResult[], extra: StoredCategory[] = []): StoredCategory[] => [
  ...rs.map((r) => ({ ...r, override: null })),
  ...extra,
];

describe('category scores', () => {
  it('gives a clean, running, well-structured project full marks', () => {
    const r = byCat(scoreProject(input()));
    expect(r.runnability!.raw).toBe(100);
    expect(r.functionality!.raw).toBe(100);
    expect(r.architecture!.raw).toBe(100);
    expect(r.security!.raw).toBe(100);
    expect(r.engineering!.raw).toBe(100);
    for (const c of Object.values(r)) {
      expect(c.formula.length).toBeGreaterThan(20);
      expect(c.parts.length).toBeGreaterThan(0);
    }
    expect(r.runnability!.evidence).toContainEqual({
      kind: 'artefact',
      key: 'o/e/runtime/run.json',
      label: 'Runtime result and logs',
    });
  });

  it('scores 0 for runnability and caps functionality when nothing runs (hard gate)', () => {
    const r = byCat(
      scoreProject(
        input({
          run: {
            status: 'failed',
            label: 'Failed',
            causes: [
              { part: 'backend', category: 'runtime_error', detail: 'Cannot find module x' },
            ],
            boot: { tier: 4, label: 'Backend could not be run' },
            backend: { health: null },
            frontend: { health: { ok: false } },
          },
          api: { executed: false, summary: { routes: 2, pass: 0, fail: 0, notExecuted: 2 } },
        }),
      ),
    );
    expect(r.runnability!.raw).toBe(0);
    expect(r.runnability!.gate).toMatch(/Cannot find module x/);
    expect(r.functionality!.raw).toBe(NOT_RUNNING_CAP); // all static signals present
    expect(r.functionality!.gate).toMatch(/capped at 30%/);
  });

  it('gives partial runnability for mocked services, harness-only backends and AI fixes', () => {
    const base = input();
    const mocked = byCat(
      scoreProject({ ...base, run: { ...base.run!, boot: { tier: 2, label: 'mocked' } } }),
    );
    expect(mocked.runnability!.raw).toBe(95);
    const harness = byCat(
      scoreProject({
        ...base,
        run: { ...base.run!, status: 'partial', boot: { tier: 3, label: 'harness' } },
      }),
    );
    expect(harness.runnability!.raw).toBe(70);
    const fixed = byCat(
      scoreProject({
        ...base,
        setup: {
          ...base.setup!,
          fixes: [{ target: 'server', source: 'ai', worked: true, description: 'npm i bcryptjs' }],
        },
      }),
    );
    expect(fixed.runnability!.raw).toBe(80);
  });

  it('leaves unexecuted routes and untested features out of functionality (summary only)', () => {
    const r = byCat(
      scoreProject(
        input({
          api: { executed: true, summary: { routes: 4, pass: 2, fail: 1, notExecuted: 1 } },
          features: [
            { name: 'A', status: 'worked' },
            { name: 'B', status: 'failed' },
            { name: 'C', status: 'not_tested' },
          ],
        }),
      ),
    );
    // 70 × 2 / 3 = 46.7, 30 × 1 / 2 = 15 → 61.7
    expect(r.functionality!.raw).toBe(61.7);
  });

  it('judges routes on the valid request: security issues and bad-input errors do not fail them', () => {
    type R = NonNullable<NonNullable<ScoringInput['api']>['routes']>[number];
    const r = (
      routeId: string,
      valid: string,
      issues: R['issues'] = [],
      status: R['status'] = 'pass',
    ): R => ({
      routeId,
      method: 'POST',
      path: `/api/${routeId}`,
      status,
      reason: '',
      cases: [
        { kind: 'valid', outcome: valid },
        { kind: 'wrong_type', outcome: 'ok' },
      ],
      issues,
    });
    const routes = [
      // Login bypass found with a bad request: still works, Security scores the bypass.
      r('login', 'ok', [{ kind: 'login_bypass', case: 'wrong_type' }], 'fail'),
      // Password hash in the response: works.
      r('me', 'ok', [{ kind: 'password_leak', case: 'valid' }], 'fail'),
      // 500 on a malformed body: works, but a robustness deduction.
      r('register', 'ok', [{ kind: 'server_error', case: 'missing_field' }], 'fail'),
      // Crash on a bad id: works, bigger deduction.
      r('item', 'ok', [{ kind: 'crash', case: 'bad_id' }], 'fail'),
      // Refused CodeLens's sample body: half.
      r('book', 'rejected', [], 'fail'),
      // 500 on the valid request: broken.
      r('pay', 'server_error', [{ kind: 'server_error', case: 'valid' }], 'fail'),
      // Needed a login CodeLens couldn't get: left out.
      r('admin', 'needs_auth', [], 'not_executed'),
    ];
    const res = byCat(
      scoreProject(
        input({
          api: {
            executed: true,
            summary: { routes: 7, pass: 0, fail: 6, notExecuted: 1 },
            routes,
          },
          features: [
            // Stored as failed (the bypass failed the route), worked out again from its routes.
            { name: 'Auth', status: 'failed', routeIds: ['login', 'me', 'register'] },
            { name: 'Payments', status: 'failed', routeIds: ['pay'] },
            { name: 'Admin', status: 'not_tested', routeIds: ['admin'] },
          ],
        }),
      ),
    ).functionality!;
    expect(res.metrics).toMatchObject({
      routes: 7,
      works: 4,
      rejected: 1,
      broken: 1,
      untested: 1,
      errorsOnBadInput: 2,
      featuresWorked: 1,
      featuresFailed: 1,
    });
    // Routes: 70 × (4 + 0.5) / 6 = 52.5; features: 30 × 1 / 2 = 15 → 67.5 / 100 = 67.5
    // Bad input: crash 5 + server error 3 = 8 → 59.5
    expect(res.deductions).toEqual([
      expect.objectContaining({ label: 'Errors on bad input', points: 8 }),
    ]);
    expect(res.raw).toBe(59.5);
    expect(res.gate).toBeNull();
  });

  it('gives static credit only, flagged, when too few routes could be tested', () => {
    const routes = Array.from({ length: 10 }, (_, i) => ({
      routeId: `r${i}`,
      method: 'GET',
      path: `/api/r${i}`,
      status: (i === 0 ? 'pass' : 'not_executed') as 'pass' | 'not_executed',
      reason: '',
      cases: [{ kind: 'valid', outcome: i === 0 ? 'ok' : 'not_registered' }],
      issues: [],
    }));
    const res = byCat(
      scoreProject(
        input({
          api: {
            executed: true,
            summary: { routes: 10, pass: 1, fail: 0, notExecuted: 9 },
            routes,
          },
        }),
      ),
    ).functionality!;
    expect(res.raw).toBe(UNMEASURED_CAP); // every static signal present
    expect(res.gate).toMatch(/Not measured: only 1 of 10 routes/);
  });

  it('marks down inline route handlers, unmounted routers and god files', () => {
    const m = {
      ...manifest,
      routes: [route('r1', 'GET', '/a', true), route('r2', 'GET', '/b', true, false)],
    };
    const r = byCat(
      scoreProject(
        input({ manifest: m, static: { ...input().static!, metrics: { largeFiles: 2 } } }),
      ),
    );
    // 0/25 handlers + 15 + 10 + 15 + 10 + 15 + (10 − 2 × 3) = 69, −10 for the unmounted router
    expect(r.architecture!.raw).toBe(59);
    expect(r.architecture!.deductions.map((d) => d.label)).toContain('Routes never mounted');
  });

  it('rescales engineering when there is no git history (zip upload)', () => {
    const r = byCat(scoreProject(input({ manifest: { ...manifest, git: undefined } })));
    expect(r.engineering!.raw).toBe(100);
    expect(r.engineering!.parts.map((p) => p.label)).not.toContain('Git history');
    const committed = {
      ...manifest,
      stats: { ...manifest.stats, ignoredDirs: ['node_modules'] },
      git: { ...manifest.git!, commitCount: 1, flags: ['single_commit' as const] },
    };
    const low = byCat(scoreProject(input({ manifest: committed })));
    expect(low.engineering!.raw).toBeLessThan(80);
  });

  it('caps security deductions per rule family and ignores the AI review', () => {
    const audit = Array.from({ length: 12 }, (_, i) => finding(`a${i}`, 'high', `npm-audit-p${i}`));
    const r = byCat(
      scoreProject(
        input({
          findings: [
            ...audit,
            finding('w1', 'medium', 'write-route-no-auth'),
            finding('ai', 'critical', null, 'AI says bad', { module: 'M7', source: 'ai' }),
            finding('q', 'high', 'complexity', 'Complex', { category: 'code_quality' }),
          ],
        }),
      ),
    );
    expect(r.security!.raw).toBe(100 - 30 - 8);
    expect(r.security!.deductions[0]).toMatchObject({
      label: 'Vulnerable dependencies',
      points: 30,
    });
  });

  it('gives the same result for the same input, whatever the finding order', () => {
    const fs = [
      finding('a', 'high', 'npm-audit-x'),
      finding('b', 'medium', 'cors-any-origin'),
      finding('c', 'critical', 'committed-env-file', 'Committed .env file'),
    ];
    const one = scoreProject(input({ findings: fs }));
    const two = scoreProject(input({ findings: [...fs].reverse() }));
    expect(one.map((c) => c.raw)).toEqual(two.map((c) => c.raw));
    expect(one.map((c) => c.deductions)).toEqual(two.map((c) => c.deductions));
    expect(scoreProject(input({ findings: fs }))).toEqual(one);
  });
});

describe('viva (understanding)', () => {
  it('is excluded until a submitted session is fully graded', () => {
    expect(understanding(null).applicable).toBe(false);
    const partial = understanding({
      sessionId: 's',
      status: 'submitted',
      questions: [
        { grade: 0.8, overridden: false },
        { grade: null, overridden: false },
      ],
    });
    expect(partial.applicable).toBe(false);
    expect(partial.reason).toMatch(/1\/2/);
  });

  it('is the mean grade once graded', () => {
    const u = understanding({
      sessionId: 's',
      status: 'graded',
      questions: [
        { grade: 0.8, overridden: false },
        { grade: 0.5, overridden: true },
      ],
    });
    expect(u).toMatchObject({ applicable: true, raw: 65, source: 'ai' });
  });
});

describe('combine', () => {
  const results = scoreProject(input());

  it('excludes the viva and rescales the other weights to 100', () => {
    const t = combine(
      stored(results, [{ ...understanding(null), override: null }]),
      DEFAULT_RUBRIC_INPUT,
      {
        understanding: 'No viva was run.',
      },
    );
    const included = t.categories.filter((c) => c.included);
    expect(included.map((c) => c.category)).not.toContain('understanding');
    expect(included.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(100, 0);
    expect(t.categories.find((c) => c.category === 'functionality')!.weight).toBeCloseTo(33.3, 1);
    expect(t.excluded).toEqual([{ category: 'understanding', reason: 'No viva was run.' }]);
    expect(t.total).toBe(100);
    expect(t.deterministicShare).toBe(1);
  });

  it('counts a graded viva and keeps deterministic evidence at 90%', () => {
    const viva = understanding({
      sessionId: 's',
      status: 'graded',
      questions: [{ grade: 0.4, overridden: false }],
    });
    const t = combine(stored(results, [{ ...viva, override: null }]), DEFAULT_RUBRIC_INPUT);
    expect(t.total).toBe(94); // 90 × 1 + 10 × 0.4
    expect(t.band).toBe('excellent');
    expect(t.deterministicShare).toBe(0.9);
  });

  it('applies an override in place of the computed raw score', () => {
    const rows = stored(results).map((c) =>
      c.category === 'functionality' ? { ...c, override: { raw: 40, note: 'demo only' } } : c,
    );
    const t = combine(rows, DEFAULT_RUBRIC_INPUT);
    const f = t.categories.find((c) => c.category === 'functionality')!;
    expect(f.raw).toBe(100);
    expect(f.effectiveRaw).toBe(40);
    expect(t.total).toBe(80);
  });

  it('re-scores with new weights from the same raw scores', () => {
    const rows = stored(results).map((c) => (c.category === 'security' ? { ...c, raw: 0 } : c));
    const a = combine(rows, DEFAULT_RUBRIC_INPUT);
    const b = combine(rows, {
      ...DEFAULT_RUBRIC_INPUT,
      weights: { ...DEFAULT_RUBRIC_INPUT.weights, security: 30 },
    });
    expect(a.total).toBe(88.9); // 100 − 10/90
    expect(b.total).toBe(72.7); // 100 − 30/110
  });
});

describe('rubric rules', () => {
  it('keeps deterministic evidence at 60% or more', () => {
    expect(weightsProblem(DEFAULT_RUBRIC_INPUT.weights)).toBeNull();
    expect(weightsProblem({ runnability: 50, understanding: 50 })).toMatch(/at most 40%/);
    expect(weightsProblem({ runnability: 0 })).toMatch(/positive/);
  });

  it('bands at 85 / 70 / 50', () => {
    const t = DEFAULT_RUBRIC_INPUT.thresholds;
    expect([85, 84.9, 70, 69.9, 50, 49.9].map((n) => bandOf(n, t))).toEqual([
      'excellent',
      'good',
      'good',
      'average',
      'average',
      'needs_work',
    ]);
  });
});

describe('red flags', () => {
  it('flags committed secrets and auth bypass whatever the score', () => {
    const flags = redFlags([
      finding('e', 'critical', 'committed-env-file', 'Committed .env file'),
      finding('k', 'critical', 'secret-aws', 'AWS access key in source'),
      finding('t', 'low', 'secret-stripe-test', 'Stripe test secret key in source'),
      finding('b', 'critical', 'api-login-bypass', 'Login bypass with a NoSQL operator', {
        module: 'M5',
      }),
      finding('old', 'high', null, 'Protected route answers without a token: GET /x', {
        module: 'M5',
      }),
      finding('ai', 'critical', 'committed-env-file', 'x', { module: 'M7' }),
      finding('c', 'medium', 'cors-any-origin'),
    ]);
    expect(flags.map((f) => [f.kind, f.findingId])).toEqual([
      ['committed_secret', 'e'],
      ['committed_secret', 'k'],
      ['auth_bypass', 'b'],
      ['auth_bypass', 'old'],
    ]);
  });
});
