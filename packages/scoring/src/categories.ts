/**
 * Raw score (0-100) per rubric category, computed from the run's evidence. Every category is
 * a sum of parts (points out of a maximum) minus deductions; parts that don't apply to the
 * project (no frontend, no git history in a zip) are left out and the rest rescaled, so a
 * project isn't punished for what it doesn't have. Same input, same score: nothing here reads
 * the clock, the network or a model.
 */
import { isScored, type ScoreCategory, type Severity } from '@codelens/shared';
import type {
  ApiRouteSummary,
  CategoryResult,
  EvidenceLink,
  ScorePart,
  ScoringFinding,
  ScoringInput,
} from './types';

export const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp = (n: number, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, n));
const pct = (a: number, b: number) => (b ? `${a}/${b}` : '0/0');

/** Hard gate (PRD): a project that doesn't run keeps at most 30% of Functionality. */
export const NOT_RUNNING_CAP = 30;

type Deduction = CategoryResult['deductions'][number];

function build(
  category: ScoreCategory,
  opts: {
    parts: ScorePart[];
    deductions?: Deduction[];
    metrics: CategoryResult['metrics'];
    formula: string;
    evidence: EvidenceLink[];
  },
): CategoryResult {
  const max = opts.parts.reduce((s, p) => s + p.max, 0);
  const points = opts.parts.reduce((s, p) => s + p.points, 0);
  const deductions = opts.deductions ?? [];
  const base = max ? (points / max) * 100 : 0;
  return {
    category,
    applicable: true,
    raw: round1(clamp(base - deductions.reduce((s, d) => s + d.points, 0))),
    source: 'deterministic',
    metrics: opts.metrics,
    parts: opts.parts.map((p) => ({ ...p, points: round1(p.points) })),
    deductions,
    formula: opts.formula,
    gate: null,
    reason: null,
    evidence: opts.evidence,
  };
}

const findingLinks = (findings: readonly ScoringFinding[], category: ScoreCategory) =>
  findings
    .filter((f) => f.category === category && isScored(f) && f.severity !== 'info')
    .map((f): EvidenceLink => ({
      kind: 'finding',
      findingId: f.id,
      title: f.title,
      severity: f.severity,
    }));

const artefact = (key: string | undefined, label: string): EvidenceLink[] =>
  key ? [{ kind: 'artefact', key, label }] : [];

// ---------------------------------------------------------------------------------------------

/** Runnability: install, backend boot, frontend, minus fixes CodeLens had to make. */
export function runnability(input: ScoringInput): CategoryResult {
  const { setup, run, manifest } = input;
  const evidence = [
    ...artefact(input.artefacts.setup, 'Install result and logs'),
    ...artefact(input.artefacts.run, 'Runtime result and logs'),
    ...findingLinks(input.findings, 'runnability'),
  ];
  const metrics: CategoryResult['metrics'] = {
    installed: setup ? setup.ok : null,
    runStatus: run?.label ?? null,
    backendTier: run?.boot.tier ?? null,
    backendUp: run ? !!run.backend.health?.ok : null,
    frontendUp: run?.frontend ? !!run.frontend.health?.ok : null,
    aiFixes: setup?.fixes.filter((f) => f.source === 'ai' && f.worked).length ?? 0,
    ruleFixes: setup?.fixes.filter((f) => f.source === 'rule' && f.worked).length ?? 0,
  };
  const formula =
    'Install (30) + backend start (45: own .env-free start 45, with services mocked 40, ' +
    'harness only 15, started but died 10) + frontend (25), over the parts the project has; ' +
    '−20 per AI setup fix, −10 per automatic fix; 0 if nothing ever ran.';

  if (!run || run.status === 'failed') {
    const res = build('runnability', { parts: [], metrics, formula, evidence });
    return {
      ...res,
      raw: 0,
      gate: run
        ? `Nothing ran (${run.causes[0]?.detail ?? run.label}): 0 points.`
        : 'The runtime stage did not run the project: 0 points.',
    };
  }

  const parts: ScorePart[] = [];
  const targets = setup?.targets ?? [];
  if (targets.length) {
    const ok = targets.filter((t) => t.ok);
    const relaxed = ok.filter((t) => t.rung === 'legacy_peer_deps' || t.rung === 'alt_node');
    parts.push({
      label: 'Install',
      points: Math.max(0, (ok.length / targets.length) * 30 - 5 * relaxed.length),
      max: 30,
      detail:
        `${pct(ok.length, targets.length)} packages installed` +
        (relaxed.length
          ? `; ${relaxed.length} only with relaxed peer deps or another Node version (−5 each)`
          : ''),
    });
  }
  if (manifest.backend) {
    const up = !!run.backend.health?.ok;
    const tier = run.boot.tier;
    const points = !up ? (tier <= 2 ? 10 : 0) : tier === 1 ? 45 : tier === 2 ? 40 : 15;
    parts.push({
      label: 'Backend starts',
      points,
      max: 45,
      detail: up
        ? run.boot.label
        : tier <= 2
          ? `${run.boot.label}, but it didn't stay up`
          : run.boot.label,
    });
  }
  if (manifest.frontend) {
    const up = !!run.frontend?.health?.ok;
    parts.push({
      label: 'Frontend serves its app',
      points: up ? 25 : 0,
      max: 25,
      detail: up
        ? 'Served HTML and stayed up'
        : (run.causes.find((c) => c.part === 'frontend')?.detail ?? 'Did not come up'),
    });
  }

  const deductions: Deduction[] = [];
  for (const f of setup?.fixes ?? []) {
    if (!f.worked) continue;
    deductions.push(
      f.source === 'ai'
        ? { label: 'AI setup fix needed', points: 20, detail: f.description }
        : { label: 'Automatic setup fix needed', points: 10, detail: f.description },
    );
  }
  return build('runnability', { parts, deductions, metrics, formula, evidence });
}

// ---------------------------------------------------------------------------------------------

/**
 * How one route did, judged on its valid request. Security problems found with the bad
 * requests (login bypass, password in the response, no auth) are Security's to score, not
 * Functionality's; a 500 on a bad request is a robustness deduction, not a broken route.
 */
export type RouteVerdict = {
  routeId: string;
  verdict: 'works' | 'rejected' | 'broken' | 'untested';
  /** The worst thing a bad request did, if anything: it crashed the server or got a 500. */
  badInput: 'crash' | 'server_error' | null;
};

const BROKEN = new Set(['server_error', 'crashed', 'no_response']);
const UNTESTED = new Set(['needs_auth', 'not_registered', 'not_found']);
const FAULT = new Set(['server_error', 'crash', 'unhandled_rejection']);

export function routeVerdict(r: ApiRouteSummary): RouteVerdict {
  const valid = r.cases.find((c) => c.kind === 'valid');
  const validFault = r.issues.some((i) => i.case === 'valid' && FAULT.has(i.kind));
  const bad = r.issues.filter((i) => i.case !== 'valid' && FAULT.has(i.kind));
  const badInput = bad.some((i) => i.kind === 'crash')
    ? 'crash'
    : bad.length
      ? 'server_error'
      : null;
  let verdict: RouteVerdict['verdict'];
  if (r.status === 'not_executed') verdict = 'untested';
  else if (validFault || (valid && BROKEN.has(valid.outcome))) verdict = 'broken';
  else if (valid && UNTESTED.has(valid.outcome)) verdict = 'untested';
  else if (valid?.outcome === 'rejected') verdict = 'rejected';
  else verdict = 'works';
  return { routeId: r.routeId, verdict, badInput };
}

/** Points off for bad requests that crashed the server or got a 500, capped. */
const BAD_INPUT_POINTS = { crash: 5, server_error: 3 } as const;
const BAD_INPUT_CAP = 15;
/** Below this share of routes tested, the API part isn't a measurement. */
const MIN_TESTED_SHARE = 0.25;
/** A project that runs but whose routes couldn't be measured: static credit up to this. */
export const UNMEASURED_CAP = 60;

/** Functionality: routes that work when used properly, features that work; static credit if not running. */
export function functionality(input: ScoringInput): CategoryResult {
  const { manifest, api, run } = input;
  const evidence = [
    ...artefact(input.artefacts.api, 'API test results and traces'),
    ...findingLinks(input.findings, 'functionality'),
  ];
  const s = api?.summary;
  const perRoute = !!api?.routes?.length;
  const verdicts = (api?.routes ?? []).map(routeVerdict);
  const byRoute = new Map(verdicts.map((v) => [v.routeId, v.verdict]));
  const count = (v: RouteVerdict['verdict']) => verdicts.filter((x) => x.verdict === v).length;
  // A feature's status from its routes' verdicts when known, else as stored.
  const features = input.features.map((f) => {
    if (!perRoute || !f.routeIds?.length) return f;
    const vs = f.routeIds.map((id) => byRoute.get(id));
    const status = vs.includes('broken')
      ? ('failed' as const)
      : vs.includes('works')
        ? ('worked' as const)
        : ('not_tested' as const);
    return { ...f, status };
  });
  const tested = features.filter((f) => f.status !== 'not_tested');
  const worked = features.filter((f) => f.status === 'worked').length;
  const matched = manifest.apiCalls.filter((c) => c.routeId).length;
  const mounted = manifest.routes.filter((r) => r.mounted).length;
  const metrics: CategoryResult['metrics'] = perRoute
    ? {
        routes: verdicts.length,
        works: count('works'),
        rejected: count('rejected'),
        broken: count('broken'),
        untested: count('untested'),
        errorsOnBadInput: verdicts.filter((v) => v.badInput).length,
      }
    : {
        routes: s?.routes ?? manifest.routes.length,
        passed: s?.pass ?? 0,
        failed: s?.fail ?? 0,
        notExecuted: s?.notExecuted ?? manifest.routes.length,
      };
  Object.assign(metrics, {
    features: features.length,
    featuresWorked: worked,
    featuresFailed: features.filter((f) => f.status === 'failed').length,
    frontendCallsMatched: manifest.apiCalls.length ? pct(matched, manifest.apiCalls.length) : null,
  });
  const running = !!run && run.status !== 'failed';

  // Static signals (0-1 each): routes mounted, frontend calls that match a route, models defined.
  const staticParts: ScorePart[] = [];
  if (manifest.routes.length)
    staticParts.push({
      label: 'Routes mounted on the app',
      points: mounted / manifest.routes.length,
      max: 1,
      detail: `${pct(mounted, manifest.routes.length)} routes are reachable`,
    });
  if (manifest.apiCalls.length && manifest.routes.length)
    staticParts.push({
      label: 'Frontend calls match backend routes',
      points: matched / manifest.apiCalls.length,
      max: 1,
      detail: `${pct(matched, manifest.apiCalls.length)} frontend API calls`,
    });
  if (manifest.backend)
    staticParts.push({
      label: 'Data models defined',
      points: manifest.models.length ? 1 : 0,
      max: 1,
      detail: `${manifest.models.length} Mongoose models`,
    });
  const staticShare = staticParts.length
    ? staticParts.reduce((a, p) => a + p.points, 0) / staticParts.reduce((a, p) => a + p.max, 0)
    : 0;
  const staticCredit = (cap: number) =>
    staticParts.map((p) => ({ ...p, points: p.points * cap, max: cap }));

  if (!running) {
    // Hard gate: credit from static analysis only, at most 30% of the category.
    return {
      ...build('functionality', {
        parts: staticCredit(NOT_RUNNING_CAP),
        metrics,
        formula:
          'Not running: static credit only, at most 30. ' +
          '30 × average of (routes mounted, frontend calls matched, models defined).',
        evidence,
      }),
      raw: round1(staticShare * NOT_RUNNING_CAP),
      gate: `The project doesn't run: Functionality is capped at ${NOT_RUNNING_CAP}% (static credit only).`,
    };
  }

  // Routes: judged on the valid request; routes that couldn't be tested are left out.
  let routePart: ScorePart | null = null;
  let measured = true;
  let testedRoutes = 0;
  let totalRoutes = 0;
  const deductions: Deduction[] = [];
  if (perRoute) {
    const works = count('works');
    const rejected = count('rejected');
    const broken = count('broken');
    testedRoutes = works + rejected + broken;
    totalRoutes = verdicts.length;
    measured = testedRoutes > 0 && testedRoutes >= MIN_TESTED_SHARE * totalRoutes;
    routePart = {
      label: 'API routes work',
      points: testedRoutes ? (70 * (works + 0.5 * rejected)) / testedRoutes : 0,
      max: 70,
      detail:
        `${works} work, ${broken} broken, ${rejected} refused CodeLens's sample request ` +
        `(counted as half), of ${testedRoutes} tested; ${count('untested')} couldn't be tested ` +
        'and are left out',
    };
    const crashes = verdicts.filter((v) => v.badInput === 'crash').length;
    const errors = verdicts.filter((v) => v.badInput === 'server_error').length;
    const points = Math.min(
      BAD_INPUT_CAP,
      crashes * BAD_INPUT_POINTS.crash + errors * BAD_INPUT_POINTS.server_error,
    );
    if (points)
      deductions.push({
        label: 'Errors on bad input',
        points,
        detail:
          `${crashes} route(s) crashed the server and ${errors} answered with a server error ` +
          `when sent a malformed request (−${BAD_INPUT_POINTS.crash} / ` +
          `−${BAD_INPUT_POINTS.server_error} each, at most −${BAD_INPUT_CAP})`,
      });
  } else if (s && s.routes) {
    // Older results without per-route detail: the summary, unexecuted routes left out.
    testedRoutes = s.pass + s.fail;
    totalRoutes = s.routes;
    measured = testedRoutes > 0 && testedRoutes >= MIN_TESTED_SHARE * totalRoutes;
    routePart = {
      label: 'API routes pass',
      points: testedRoutes ? (70 * s.pass) / testedRoutes : 0,
      max: 70,
      detail: `${s.pass} passed, ${s.fail} failed; ${s.notExecuted} not executed are left out`,
    };
  }
  const deducted = deductions.reduce((a, d) => a + d.points, 0);

  if (!measured) {
    // It runs, but CodeLens couldn't call enough routes to judge them: static credit, flagged.
    return {
      ...build('functionality', {
        parts: staticCredit(UNMEASURED_CAP),
        deductions,
        metrics,
        formula:
          `Runs, but too few routes could be tested to measure: static credit only, at most ` +
          `${UNMEASURED_CAP}. ${UNMEASURED_CAP} × average of (routes mounted, frontend calls ` +
          'matched, models defined) − errors on bad input.',
        evidence,
      }),
      raw: round1(clamp(staticShare * UNMEASURED_CAP - deducted)),
      gate:
        `Not measured: only ${testedRoutes} of ${totalRoutes} routes could be tested` +
        (api?.reason ? ` (${api.reason})` : '') +
        `, so Functionality gets static credit only, at most ${UNMEASURED_CAP}.`,
    };
  }

  const parts: ScorePart[] = routePart ? [routePart] : [];
  if (tested.length)
    parts.push({
      label: 'Features work end to end',
      points: (30 * worked) / tested.length,
      max: 30,
      detail:
        `${worked} of ${tested.length} tested features worked; ` +
        `${features.length - tested.length} untested are left out`,
    });
  if (!parts.length)
    parts.push({
      label: 'Runs, nothing to test',
      points: 50,
      max: 100,
      detail: 'The project runs but has no API routes or features to test',
    });
  return build('functionality', {
    parts,
    deductions,
    metrics,
    formula:
      '70 × (routes that work + ½ refused) / routes tested, judged on the valid request, ' +
      '+ 30 × features that worked / features tested, over the parts the project has. Routes ' +
      "and features that couldn't be tested are left out. −3 per route that answers a bad " +
      'request with a server error (−5 if it crashes the server), at most −15. Security ' +
      'problems found with bad requests count under Security only.',
    evidence,
  });
}

// ---------------------------------------------------------------------------------------------

/** Architecture: layering of backend and frontend, wiring between them, no god files. */
export function architecture(input: ScoringInput): CategoryResult {
  const { manifest: m, architecture: a } = input;
  const layers = new Set(a?.layers.map((l) => l.layer) ?? []);
  const fileLayer = new Map(a?.layers.flatMap((g) => g.files.map((f) => [f, g.layer] as const)));
  const layerOf = (file: string) => fileLayer.get(file);
  const parts: ScorePart[] = [];
  const deductions: Deduction[] = [];

  if (m.routes.length) {
    const separate = m.routes.filter((r) => r.handler.file !== r.declaredAt.file).length;
    parts.push({
      label: 'Route logic in its own handlers',
      points: (25 * separate) / m.routes.length,
      max: 25,
      detail: `${pct(separate, m.routes.length)} routes call a handler defined outside the route file`,
    });
  }
  if (m.models.length) {
    const inLayer = m.models.filter((x) => layerOf(x.location.file) === 'model').length;
    parts.push({
      label: 'Models in a model layer',
      points: (15 * inLayer) / m.models.length,
      max: 15,
      detail: `${pct(inLayer, m.models.length)} models live in model files`,
    });
  }
  if (m.backend) {
    const split = layers.has('config') || layers.has('middleware') || layers.has('service');
    parts.push({
      label: 'Server setup split up',
      points: split ? 10 : 0,
      max: 10,
      detail: split
        ? 'Config, middleware or services are kept apart from the server entry'
        : 'Everything outside routes and models sits in the server entry or loose files',
    });
  }
  if (m.frontend) {
    const pages = layers.has('page');
    const components = layers.has('component');
    parts.push({
      label: 'Pages and components separated',
      points: pages && components ? 15 : pages || components ? 7 : 0,
      max: 15,
      detail:
        pages && components
          ? 'Pages and reusable components are in separate folders'
          : pages || components
            ? `Only ${pages ? 'pages' : 'components'} are separated`
            : 'No page or component structure',
    });
  }
  if (m.frontend && m.apiCalls.length) {
    const central = layers.has('api_client') || layers.has('state');
    parts.push({
      label: 'API calls kept in one place',
      points: central ? 10 : 0,
      max: 10,
      detail: central
        ? 'API calls go through an API client or state layer'
        : 'API calls are spread through pages and components',
    });
    if (m.routes.length) {
      const matched = m.apiCalls.filter((c) => c.routeId).length;
      parts.push({
        label: 'Frontend calls match backend routes',
        points: (15 * matched) / m.apiCalls.length,
        max: 15,
        detail: `${pct(matched, m.apiCalls.length)} frontend API calls reach a backend route`,
      });
    }
  }
  const large = input.static?.metrics.largeFiles ?? 0;
  parts.push({
    label: 'No god files',
    points: Math.max(0, 10 - 3 * large),
    max: 10,
    detail: large ? `${large} very large files (−3 each)` : 'No very large files',
  });
  const unmounted = m.routes.filter((r) => !r.mounted).length;
  if (unmounted)
    deductions.push({
      label: 'Routes never mounted',
      points: 10,
      detail: `${unmounted} routes belong to a router the app never mounts`,
    });

  return build('architecture', {
    parts,
    deductions,
    metrics: {
      layers: [...layers].sort().join(', ') || null,
      routes: m.routes.length,
      models: m.models.length,
      pages: m.pages.length,
      apiCalls: m.apiCalls.length,
      largeFiles: large,
      unmountedRoutes: unmounted,
    },
    formula:
      'Handlers outside route files (25) + models in a model layer (15) + server setup split ' +
      '(10) + pages/components (15) + central API client (10) + frontend calls matched (15) + ' +
      'no god files (10), over the parts the project has; −10 if a router is never mounted. ' +
      'Computed from the code; the AI review is shown separately and not scored.',
    evidence: [
      ...artefact(input.artefacts.static, 'Static analysis report and import graph'),
      ...artefact(input.artefacts.manifest, 'Project manifest (routes, models, pages)'),
      ...findingLinks(input.findings, 'architecture'),
    ],
  });
}

// ---------------------------------------------------------------------------------------------

export const SEVERITY_POINTS: Record<Severity, number> = {
  critical: 40,
  high: 20,
  medium: 8,
  low: 2,
  info: 0,
};

/** Rule families share one cap, so 12 vulnerable packages don't each cost 20 points. */
const FAMILIES: Array<{ re: RegExp; family: string; label: string; cap: number }> = [
  { re: /^npm-audit/, family: 'npm-audit', label: 'Vulnerable dependencies', cap: 30 },
  {
    re: /^(secret-|committed-env-file$|jwt-hardcoded-secret$)/,
    family: 'secrets',
    label: 'Secrets in the repository',
    cap: 60,
  },
  {
    re: /^write-route-no-auth$/,
    family: 'auth-coverage',
    label: 'Unprotected write routes',
    cap: 30,
  },
  { re: /^install-/, family: 'install-scripts', label: 'Install scripts', cap: 30 },
];
const DEFAULT_CAP = 40;

/** Security: 100 minus points per scored security finding, capped per rule family. */
export function security(input: ScoringInput): CategoryResult {
  const findings = input.findings.filter((f) => f.category === 'security' && isScored(f));
  const groups = new Map<string, { label: string; cap: number; points: number; n: number }>();
  for (const f of findings) {
    const pts = SEVERITY_POINTS[f.severity];
    if (!pts) continue;
    const key = f.ruleId ?? f.title;
    const fam = FAMILIES.find((x) => x.re.test(key));
    const id = fam?.family ?? key;
    const g = groups.get(id) ?? {
      label: fam?.label ?? f.title,
      cap: fam?.cap ?? DEFAULT_CAP,
      points: 0,
      n: 0,
    };
    g.points += pts;
    g.n++;
    groups.set(id, g);
  }
  const deductions: Deduction[] = [...groups.values()]
    .map((g) => ({
      label: g.label,
      points: Math.min(g.cap, g.points),
      detail: `${g.n} finding${g.n === 1 ? '' : 's'}${g.points > g.cap ? ` (capped at ${g.cap})` : ''}`,
    }))
    .sort((a, b) => b.points - a.points || a.label.localeCompare(b.label));
  const count = (sev: Severity) => findings.filter((f) => f.severity === sev).length;
  return build('security', {
    parts: [{ label: 'Starting score', points: 100, max: 100, detail: 'Before deductions' }],
    deductions,
    metrics: {
      critical: count('critical'),
      high: count('high'),
      medium: count('medium'),
      low: count('low'),
    },
    formula:
      '100 − per finding: critical 40, high 20, medium 8, low 2; each rule family capped ' +
      '(vulnerable dependencies 30, secrets 60, unprotected write routes 30, others 40).',
    evidence: [
      ...findingLinks(input.findings, 'security'),
      ...artefact(input.artefacts.static, 'Static analysis report (npm audit, secrets, auth)'),
    ],
  });
}

// ---------------------------------------------------------------------------------------------

const START_SCRIPT = /^(start|dev|serve|server)$/;

/** Engineering practices: git history, tests, README, env example, scripts and lockfile. */
export function engineering(input: ScoringInput): CategoryResult {
  const { manifest: m } = input;
  const readme = input.static?.readme;
  const parts: ScorePart[] = [];
  const deductions: Deduction[] = [];

  const git = m.git;
  if (git) {
    const steady = !git.flags.includes('single_commit') && !git.flags.includes('bulk_commit');
    parts.push({
      label: 'Git history',
      points:
        (10 * Math.min(git.commitCount, 20)) / 20 +
        (steady ? 10 : 0) +
        (git.flags.includes('last_minute') ? 0 : 5),
      max: 25,
      detail:
        `${git.commitCount} commits over ${Math.round(git.spanDays)} days` +
        (git.flags.length ? ` (${git.flags.join(', ').replace(/_/g, ' ')})` : ''),
    });
  }
  const tests = m.tests;
  const files = tests?.testFiles.length ?? 0;
  const cases = tests?.testCases ?? 0;
  parts.push({
    label: 'Automated tests',
    points: (files ? 10 : 0) + Math.min(cases, 10),
    max: 20,
    detail: files ? `${files} test files, ${cases} test cases` : 'No test files',
  });
  const hasEnv = m.envVars.length > 0;
  parts.push({
    label: 'README',
    points: readme?.file
      ? 7 +
        (readme.hasInstallSteps ? 6 : 0) +
        (readme.hasRunSteps ? 6 : 0) +
        (readme.mentionsEnv || !hasEnv ? 6 : 0)
      : 0,
    max: 25,
    detail: readme?.file
      ? [
          readme.file,
          readme.hasInstallSteps ? 'install steps' : 'no install steps',
          readme.hasRunSteps ? 'run steps' : 'no run steps',
          hasEnv ? (readme.mentionsEnv ? 'mentions env' : "doesn't mention env") : null,
        ]
          .filter(Boolean)
          .join(', ')
      : 'No README',
  });
  if (hasEnv && readme) {
    parts.push({
      label: '.env.example',
      points:
        (readme.hasEnvExample ? 10 : 0) +
        (readme.envTotal ? (5 * readme.envDocumented) / readme.envTotal : 0),
      max: 15,
      detail:
        `${readme.hasEnvExample ? 'Has' : 'No'} .env.example; ` +
        `${pct(readme.envDocumented, readme.envTotal)} variables documented`,
    });
  }
  const runnable = m.packages.filter((p) => p.role === 'frontend' || p.role === 'backend');
  const withStart = runnable.filter((p) =>
    Object.keys(p.scripts).some((s) => START_SCRIPT.test(s)),
  );
  if (runnable.length) {
    parts.push({
      label: 'Start scripts',
      points: (10 * withStart.length) / runnable.length,
      max: 10,
      detail: `${pct(withStart.length, runnable.length)} packages have a start or dev script`,
    });
  }
  parts.push({
    label: 'Lockfile',
    points: m.packageManager.lockfile ? 5 : 0,
    max: 5,
    detail: m.packageManager.lockfile ?? 'No lockfile committed',
  });
  if (m.stats.ignoredDirs.some((d) => d === 'node_modules' || d.endsWith('/node_modules')))
    deductions.push({
      label: 'node_modules committed',
      points: 5,
      detail: 'Dependencies are checked into the repository',
    });

  return build('engineering', {
    parts,
    deductions,
    metrics: {
      commits: git?.commitCount ?? null,
      gitFlags: git?.flags.join(', ') || null,
      testFiles: files,
      testCases: cases,
      readme: readme?.file ?? null,
      envExample: readme?.hasEnvExample ?? null,
      lockfile: m.packageManager.lockfile ?? null,
    },
    formula:
      'Git history (25: commits up to 20, no single/bulk commit, not last-minute) + tests (20) + ' +
      'README (25) + .env.example (15) + start scripts (10) + lockfile (5), over the parts that ' +
      'apply; −5 if node_modules is committed.',
    evidence: [
      ...artefact(input.artefacts.manifest, 'Project manifest (git history, tests, scripts)'),
      ...artefact(input.artefacts.static, 'Static analysis report (README, env)'),
      ...findingLinks(input.findings, 'engineering'),
    ],
  });
}

// ---------------------------------------------------------------------------------------------

export type VivaInput = {
  sessionId: string;
  status: string;
  questions: ReadonlyArray<{ grade: number | null; overridden: boolean }>;
} | null;

/** Understanding: mean viva grade, once every question of a submitted session is graded. */
export function understanding(viva: VivaInput): CategoryResult {
  const base: CategoryResult = {
    category: 'understanding',
    applicable: false,
    raw: 0,
    source: 'ai',
    metrics: {},
    parts: [],
    deductions: [],
    formula: "Mean viva grade × 100 (AI grade, or the evaluator's override).",
    gate: null,
    reason: null,
    evidence: [],
  };
  const qs = viva?.questions ?? [];
  const graded = qs.filter((q) => q.grade !== null);
  const overridden = qs.filter((q) => q.overridden).length;
  const metrics = {
    questions: qs.length,
    graded: graded.length,
    overridden,
    session: viva?.status ?? null,
  };
  if (!viva || !qs.length) return { ...base, metrics, reason: 'No viva was run.' };
  if (graded.length < qs.length)
    return {
      ...base,
      metrics,
      reason: `Viva not graded yet (${graded.length}/${qs.length} questions graded).`,
    };
  const mean = graded.reduce((s, q) => s + q.grade!, 0) / qs.length;
  return {
    ...base,
    applicable: true,
    raw: round1(mean * 100),
    source: overridden === qs.length ? 'evaluator' : 'ai',
    metrics,
    parts: [
      {
        label: 'Viva answers',
        points: round1(mean * 100),
        max: 100,
        detail: `${qs.length} questions graded${overridden ? `, ${overridden} by the evaluator` : ''}`,
      },
    ],
    evidence: [{ kind: 'viva', sessionId: viva.sessionId, label: 'Graded viva session' }],
  };
}
