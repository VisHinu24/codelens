/**
 * M5 API testing, in the sandbox the runtime stage left running (no second boot).
 *
 *   1. Plan every extracted route (`api-plan.ts`).
 *   2. Run `shim/api-runner.cjs` next to the backend: database snapshot, register + login a
 *      test user, then each route's cases. One trace per request (`api-traces.jsonl`).
 *   3. If the backend dies on a request, restart it (same command, up to 3 times) and carry on
 *      with the routes that are left.
 *   4. Judge each route: pass / fail / not executed (with the reason), plus issues
 *      (500s, unhandled rejections, unprotected routes, password leaks, no input validation,
 *      login bypasses).
 *
 * Every route in the manifest ends with a result, even when nothing could run.
 */
import type { Sandbox } from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { randomBytes } from 'node:crypto';
import { apiPlan, type ApiCase, type ApiPlan, type CaseKind, type RoutePlan } from './api-plan';
import { SANDBOX_SHIM_DIR } from './paths';
import { exitCode, parseLines, probe, relaunch, type Launched } from './proc';
import type { ReadFile } from './start';

export type ApiTrace = {
  routeId: string;
  case: CaseKind;
  field?: string;
  at: string;
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: unknown;
  };
  response:
    | { error: string; ms: number }
    | {
        status: number;
        ms: number;
        contentType: string;
        size: number;
        shape: unknown;
        body: string;
        passwordLeaks: string[];
        setCookie: boolean;
      };
  server: {
    events: Array<{ kind: 'uncaught' | 'unhandled_rejection'; message: string }>;
    logLines: string[];
  };
  crashed?: boolean;
  /** It answered, then the server died (e.g. an error thrown after `res.send`). */
  crashedAfterResponse?: boolean;
};

export type CaseOutcome =
  | 'ok'
  | 'server_error'
  | 'rejected'
  | 'needs_auth'
  | 'not_found'
  | 'not_registered'
  | 'no_response'
  | 'crashed'
  | 'accepted_invalid'
  | 'unprotected'
  | 'login_bypass'
  | 'accepts_wrong_password'
  | 'duplicate_account';

export const ISSUE_KINDS = [
  'server_error',
  'unhandled_rejection',
  'crash',
  'unprotected',
  'password_leak',
  'login_bypass',
  'accepts_wrong_password',
  'no_validation',
  'duplicate_account',
  'stack_trace',
] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

export type RouteIssue = { kind: IssueKind; case: CaseKind; detail: string; trace: number };

export type CaseResult = {
  kind: CaseKind;
  field?: string;
  status: number | null;
  ms: number | null;
  outcome: CaseOutcome;
  /** Index into `traces`. */
  trace: number;
};

export type RouteStatus = 'pass' | 'fail' | 'not_executed';

export type RouteResult = {
  routeId: string;
  method: string;
  path: string;
  status: RouteStatus;
  /** Why it failed or wasn't executed; empty for a clean pass. */
  reason: string;
  protected: boolean;
  role: RoutePlan['role'];
  cases: CaseResult[];
  issues: RouteIssue[];
  /** Valid request: latency and response shape. */
  latencyMs: number | null;
  shape: unknown;
};

export type ApiAuth = {
  register: { routeId: string; status: number | null } | null;
  login: { routeId: string; status: number | null } | null;
  /** Where the token the protected routes got came from. */
  tokenFrom: 'register' | 'login' | 'cookie' | 'other' | null;
  promoted: Record<string, unknown> | null;
};

export type ApiResult = {
  executed: boolean;
  /** Why nothing ran (backend not up). */
  reason?: string;
  baseUrl: string | null;
  tier: 1 | 2 | 3 | null;
  auth: ApiAuth;
  routes: RouteResult[];
  traces: ApiTrace[];
  restarts: Array<{ routeId: string; case: CaseKind; back: boolean }>;
  /** Runner problems worth knowing (database snapshot failed, promotion failed...). */
  notes: string[];
  summary: {
    routes: number;
    pass: number;
    fail: number;
    notExecuted: number;
    requests: number;
    issues: Partial<Record<IssueKind, number>>;
    /** Median latency of valid requests that answered. */
    p50Ms: number | null;
  };
  durationMs: number;
};

const parse = (t: ApiTrace): Record<string, unknown> | null => {
  if ('error' in t.response) return null;
  try {
    const j = JSON.parse(t.response.body) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

// A stack frame in the body, raw (`\n    at f (/work/...)`) or JSON-escaped (`\\n    at ...`).
const STACK = /(\\n|\n)\s+at [^\n]*?\(?(\/|node:|[A-Za-z]:\\)/;
/** The body carries a server stack trace (`err.stack` sent to the client). */
export const stackLeak = (t: ApiTrace) => !('error' in t.response) && STACK.test(t.response.body);

const ERROR_MESSAGE =
  /Cast to \w+ failed|validation failed|Illegal arguments|Cannot read propert|is not defined|is not a function|E11000|MongoServerError|buffering timed out/i;
/**
 * A 2xx whose body is an error: typically an error handler that copies `res.statusCode`
 * (still 200) for errors nobody set a status for.
 */
export function errorBody(t: ApiTrace): boolean {
  const j = parse(t);
  if (!j) return false;
  const msg =
    typeof j.message === 'string' ? j.message : typeof j.error === 'string' ? j.error : '';
  return (typeof j.stack === 'string' && /\n\s+at /.test(j.stack)) || ERROR_MESSAGE.test(msg);
}

/**
 * A 2xx that refuses the request in its body: `{ "error": "You must be logged in" }`,
 * `{ "success": false, ... }`. The app said no, only with the wrong status code.
 */
export function refusalBody(t: ApiTrace): boolean {
  const j = parse(t);
  if (!j) return false;
  if (j.success === false || j.ok === false || j.status === 'error' || j.status === 'fail')
    return true;
  const err = j.error ?? j.errors ?? j.err;
  if (err && (typeof err === 'string' || typeof err === 'object')) return true;
  const msg = typeof j.message === 'string' ? j.message : typeof j.msg === 'string' ? j.msg : '';
  const keys = Object.keys(j).filter(
    (k) => !['message', 'msg', 'status', 'statusCode', 'code'].includes(k),
  );
  return (
    !keys.length &&
    /not authori[sz]ed|unauthori[sz]ed|log ?in|token|denied|forbidden|must be|required|invalid|not found|does not exist|already exists|incorrect|wrong|missing|fail/i.test(
      msg,
    )
  );
}

/** Express's own 404 (`Cannot GET /x`): no route matched at runtime. */
const expressNotFound = (t: ApiTrace) =>
  !('error' in t.response) &&
  /Cannot (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \//.test(t.response.body);

function judgeCase(c: ApiCase, r: RoutePlan, t: ApiTrace, hasToken: boolean): CaseOutcome {
  if (t.crashed) return 'crashed';
  if ('error' in t.response) return 'no_response';
  const s = t.response.status;
  if (s >= 500) return 'server_error';
  // An error sent back with a success status is still a server error (wrong status code).
  if (s < 300 && errorBody(t) && !(r.role === 'login' && hasTokenIn(t))) return 'server_error';
  // Refused in the body with a 2xx: for a negative case that's the right answer (wrong code).
  const refused = s < 300 && refusalBody(t) && !hasTokenIn(t);
  if (refused && c.kind !== 'valid') return 'ok';
  switch (c.kind) {
    case 'valid':
      if (refused)
        return r.protected && !hasToken && /log ?in|token|authori/i.test(firstLine(t))
          ? 'needs_auth'
          : 'rejected';
      if (s < 400) return 'ok';
      if ((s === 401 || s === 403) && r.protected && !hasToken) return 'needs_auth';
      if (s === 404) return expressNotFound(t) ? 'not_registered' : 'not_found';
      return 'rejected';
    case 'no_auth':
      return s >= 200 && s < 300 ? 'unprotected' : 'ok';
    case 'wrong_password':
      return s >= 200 && s < 300 && hasTokenIn(t) ? 'accepts_wrong_password' : 'ok';
    case 'duplicate':
      return s >= 200 && s < 300 ? 'duplicate_account' : 'ok';
    case 'wrong_type':
      if (r.role === 'login') return s >= 200 && s < 300 && hasTokenIn(t) ? 'login_bypass' : 'ok';
      return s >= 200 && s < 300 ? 'accepted_invalid' : 'ok';
    case 'missing_field':
    case 'bad_id':
      return s >= 200 && s < 300 ? 'accepted_invalid' : 'ok';
  }
}

const hasTokenIn = (t: ApiTrace) =>
  !('error' in t.response) &&
  (t.response.setCookie ||
    /eyJ[\w-]+\.[\w-]+\.[\w-]+|"(token|accessToken|access_token|jwt)"/.test(t.response.body));

const firstLine = (t: ApiTrace) => {
  if ('error' in t.response) return t.response.error;
  const b = t.response.body.trim();
  try {
    const j = JSON.parse(b) as Record<string, unknown>;
    const m = j.message ?? j.error ?? j.msg ?? j.errors;
    if (m) return typeof m === 'string' ? m : JSON.stringify(m).slice(0, 200);
  } catch {
    // not JSON
  }
  const pre = b.match(/<pre>([\s\S]*?)<\/pre>/i)?.[1];
  const text = pre ?? b.replace(/<[^>]+>/g, ' ');
  return text.replace(/\s+/g, ' ').trim().slice(0, 160) || '(empty body)';
};

const LEAK_IGNORE = /(^|\.)(errors?|message|msg|validation|fields?)(\.|$)/i;

const CASE_LABEL: Record<CaseKind, string> = {
  valid: 'valid request',
  no_auth: 'request without a token',
  missing_field: 'missing field',
  wrong_type: 'wrong type',
  bad_id: 'malformed id',
  wrong_password: 'wrong password',
  duplicate: 'same account again',
};

/** Turns the traces of one route into its result. */
export function judgeRoute(
  r: RoutePlan,
  traces: ApiTrace[],
  ctx: { hasToken: boolean; loginStatus: number | null; notReached: string },
): RouteResult {
  const base: RouteResult = {
    routeId: r.id,
    method: r.method,
    path: r.path,
    status: 'not_executed',
    reason: '',
    protected: r.protected,
    role: r.role,
    cases: [],
    issues: [],
    latencyMs: null,
    shape: null,
  };
  if (r.skip) return { ...base, reason: r.skip };
  const mine = traces.map((t, i) => ({ t, i })).filter(({ t }) => t.routeId === r.id);
  if (!mine.length) return { ...base, reason: ctx.notReached };

  const issue = (kind: IssueKind, kase: CaseKind, detail: string, trace: number) => {
    if (!base.issues.some((x) => x.kind === kind && x.case === kase))
      base.issues.push({ kind, case: kase, detail, trace });
  };
  for (const { t, i } of mine) {
    const c = r.cases.find((x) => x.kind === t.case) ?? { kind: t.case };
    const outcome = judgeCase(c, r, t, ctx.hasToken);
    const res = t.response;
    base.cases.push({
      kind: t.case,
      ...(t.field ? { field: t.field } : {}),
      status: 'error' in res ? null : res.status,
      ms: res.ms ?? null,
      outcome,
      trace: i,
    });
    const what = CASE_LABEL[t.case] + (t.field ? ` (${t.field})` : '');
    const status = 'error' in res ? res.error : `${res.status}`;
    if (outcome === 'server_error')
      issue(
        'server_error',
        t.case,
        `${what} → ${status}${'status' in res && res.status < 500 ? ' with an error in the body (wrong status code)' : ''}: ${firstLine(t)}`,
        i,
      );
    if (stackLeak(t))
      issue('stack_trace', t.case, `The ${what} got a server stack trace back (${status}).`, i);
    if (outcome === 'crashed')
      issue(
        'crash',
        t.case,
        `The server process died on the ${what}${t.crashedAfterResponse ? ', right after answering it' : ''}.`,
        i,
      );
    for (const e of t.server.events)
      issue(
        'unhandled_rejection',
        t.case,
        `${e.kind === 'uncaught' ? 'Uncaught exception' : 'Unhandled promise rejection'} on the ${what}: ${e.message.split('\n')[0]}`,
        i,
      );
    if (outcome === 'unprotected')
      issue(
        'unprotected',
        t.case,
        `Answered ${status} without a token (auth middleware: expected 401/403).`,
        i,
      );
    // `{ error: { password: 'is required' } }` is a validation message, not a leak.
    const leaks = 'error' in res ? [] : res.passwordLeaks.filter((p) => !LEAK_IGNORE.test(p));
    if (leaks.length)
      issue(
        'password_leak',
        t.case,
        `The response contains a password field: ${leaks.join(', ')}.`,
        i,
      );
    if (outcome === 'login_bypass')
      issue(
        'login_bypass',
        t.case,
        `Logged in with \`{"$ne": null}\` as ${t.field}: NoSQL injection.`,
        i,
      );
    if (outcome === 'accepts_wrong_password')
      issue('accepts_wrong_password', t.case, 'Logged in with a wrong password.', i);
    if (outcome === 'duplicate_account')
      issue('duplicate_account', t.case, 'Registered the same email twice.', i);
    if (outcome === 'accepted_invalid')
      issue('no_validation', t.case, `Accepted a request with a ${what} (${status}).`, i);
  }

  const valid = base.cases.find((c) => c.kind === 'valid');
  const vt = valid ? traces[valid.trace]! : null;
  if (valid && vt && !('error' in vt.response)) {
    base.latencyMs = vt.response.ms;
    base.shape = vt.response.shape;
  }
  // Most serious first: the reason a route fails names the worst thing found.
  const SERIOUS: IssueKind[] = [
    'login_bypass',
    'accepts_wrong_password',
    'unprotected',
    'password_leak',
    'crash',
    'server_error',
    'unhandled_rejection',
  ];
  const serious = base.issues
    .filter((x) => SERIOUS.includes(x.kind))
    .sort((a, b) => SERIOUS.indexOf(a.kind) - SERIOUS.indexOf(b.kind));
  if (!valid) {
    base.status = serious.length ? 'fail' : 'pass';
    base.reason = serious[0]?.detail ?? '';
    return base;
  }
  switch (valid.outcome) {
    case 'ok':
      base.status = serious.length ? 'fail' : 'pass';
      base.reason = serious[0]?.detail ?? '';
      break;
    case 'needs_auth':
      base.status = serious.length ? 'fail' : 'not_executed';
      base.reason =
        serious[0]?.detail ??
        (ctx.loginStatus === null
          ? `Needs a logged-in user (${valid.status}); no register/login route was found to get a token.`
          : `Needs a logged-in user (${valid.status}); logging in the test user returned ${ctx.loginStatus}.`);
      break;
    case 'not_found':
      base.status = serious.length ? 'fail' : 'not_executed';
      base.reason = serious[0]?.detail ?? `No matching record to address (404: ${firstLine(vt!)}).`;
      break;
    case 'not_registered':
      base.status = serious.length ? 'fail' : 'not_executed';
      base.reason =
        serious[0]?.detail ??
        `Not registered when the app runs (Express answered "${firstLine(vt!).slice(0, 60)}"); it may only exist in production mode.`;
      break;
    default:
      base.status = 'fail';
      base.reason =
        valid.outcome === 'rejected'
          ? `Rejected the generated valid request (${valid.status}${(valid.status ?? 0) < 300 ? ', error in the body' : ''}): ${firstLine(vt!)}`
          : (serious[0]?.detail ?? `${valid.outcome} on the valid request.`);
  }
  return base;
}

function summarize(routes: RouteResult[], traces: ApiTrace[]): ApiResult['summary'] {
  const issues: Partial<Record<IssueKind, number>> = {};
  for (const r of routes) for (const i of r.issues) issues[i.kind] = (issues[i.kind] ?? 0) + 1;
  const lat = routes
    .map((r) => r.latencyMs)
    .filter((x): x is number => typeof x === 'number')
    .sort((a, b) => a - b);
  return {
    routes: routes.length,
    pass: routes.filter((r) => r.status === 'pass').length,
    fail: routes.filter((r) => r.status === 'fail').length,
    notExecuted: routes.filter((r) => r.status === 'not_executed').length,
    requests: traces.length,
    issues,
    p50Ms: lat.length ? lat[Math.floor(lat.length / 2)]! : null,
  };
}

/** Every route not executed, with one reason (the backend never came up, etc.). */
export async function apiNotExecuted(
  manifest: ProjectManifest,
  read: ReadFile,
  reason: string,
): Promise<ApiResult> {
  const plan = await apiPlan(manifest, read);
  const routes = plan.routes.map((r) =>
    judgeRoute(r, [], { hasToken: false, loginStatus: null, notReached: reason }),
  );
  return {
    executed: false,
    reason,
    baseUrl: null,
    tier: null,
    auth: { register: null, login: null, tokenFrom: null, promoted: null },
    routes,
    traces: [],
    restarts: [],
    notes: [],
    summary: summarize(routes, []),
    durationMs: 0,
  };
}

type RunnerOut = {
  auth?: {
    registered: number | null;
    loggedIn: number | null;
    tokenFrom: ApiAuth['tokenFrom'];
    promoted: Record<string, unknown> | null;
    promoteError?: string;
  };
  collections?: Array<{ name: string; sampled: number }>;
  done?: string[];
  crashedOn?: { routeId: string; case: CaseKind } | null;
  error?: string | null;
};

type RunnerPlan = {
  base: string;
  mongoUrl: string | null;
  cwd: string;
  nonce: string;
  password: string;
  routes: RoutePlan[];
  only: string[];
  auth: ApiPlan['auth'];
  userModel: ApiPlan['userModel'];
  promote: ApiPlan['promote'];
  requestTimeoutMs: number;
  budgetMs: number;
  traces: string;
  shimLog: string;
  appLog: string;
  exitFile: string;
};

/** One run of `api-runner.cjs` over the remaining routes; returns what it wrote. */
async function runRound(
  sb: Sandbox,
  round: number,
  plan: RunnerPlan,
  opts: {
    clean: (t: string) => string;
    log?: (msg: string, data?: Record<string, unknown>) => void;
    remaining: number;
  },
): Promise<RunnerOut> {
  const out = `/tmp/.codelens-api-out-${round}.json`;
  const planFile = `/tmp/.codelens-api-plan-${round}.json`;
  await sb.writeFile(planFile, JSON.stringify({ ...plan, out }));
  opts.log?.('api tests started', { round, routes: opts.remaining });
  const res = await sb.exec(`node ${SANDBOX_SHIM_DIR}/api-runner.cjs`, {
    env: { NODE_OPTIONS: '', CODELENS_API_PLAN: planFile },
    cwd: plan.cwd,
    timeoutMs: plan.budgetMs + 60_000,
  });
  try {
    return JSON.parse((await sb.readFile(out, 2_000_000)).trim() || '{}') as RunnerOut;
  } catch {
    return { error: opts.clean(res.stderr).slice(-300) || 'the runner wrote no result' };
  }
}

/** Kills the backend if it still runs, starts it again and waits up to 60 s for its port. */
async function restartBackend(sb: Sandbox, p: Launched, n: number, port: number) {
  if ((await exitCode(sb, p)) === null) {
    // Still running (it just stopped answering): kill it first.
    await sb.exec(`kill -KILL -- -${p.pid} 2>/dev/null; true`, { timeoutMs: 30_000 });
  }
  const next = await relaunch(sb, p, n);
  const v = await probe(sb, next, { timeoutMs: 60_000, ports: [port], only: true });
  return { ...next, state: v.state };
}

/** How the auth flow went, from the first round (later rounds reuse its user). */
function authSummary(plan: ApiPlan, first: RunnerOut | null): ApiAuth {
  return {
    register: plan.auth.register
      ? { routeId: plan.auth.register, status: first?.auth?.registered ?? null }
      : null,
    login: plan.auth.login
      ? { routeId: plan.auth.login, status: first?.auth?.loggedIn ?? null }
      : null,
    tokenFrom: first?.auth?.tokenFrom ?? null,
    promoted: first?.auth?.promoted ?? null,
  };
}

/**
 * Most routes "not registered": the routers are mounted under a prefix static analysis couldn't
 * see (one built from an env var, a config file...), not a per-route problem. Says so once.
 */
function explainPrefixMounts(routes: RouteResult[], notes: string[]) {
  const ran = routes.filter((r) => r.cases.length);
  const unregistered = routes.filter((r) =>
    r.reason.startsWith('Not registered when the app runs'),
  );
  if (unregistered.length < 3 || unregistered.length < ran.length / 2) return;
  notes.push(`${unregistered.length} of ${ran.length} routes answered Express's "Cannot …" 404`);
  for (const r of unregistered)
    r.reason =
      'Not registered at the extracted path: the routers seem to be mounted under a prefix set at runtime (e.g. from an env var or config), so the static path got Express\'s "Cannot …" 404.';
}

export type ApiTestOptions = {
  sandbox: Sandbox;
  manifest: ProjectManifest;
  read: ReadFile;
  /** The backend the runtime stage left running. */
  running: Launched & { port: number; tier: 1 | 2 | 3 };
  /** Sandbox MongoDB URL with the app's database. */
  mongoUrl: string | null;
  /** Directory the backend runs in (for the MongoDB driver). */
  cwd: string;
  /** Total time for all requests (default 8 min). */
  budgetMs?: number;
  /** Removes evaluator-supplied values from logs. */
  clean?: (t: string) => string;
  log?: (msg: string, data?: Record<string, unknown>) => void;
};

/**
 * Sends the requests in rounds: when the backend crashes, it is restarted (up to 3 times) and
 * the next round goes on after the route that crashed it.
 */
async function runRounds(
  sb: Sandbox,
  opts: ApiTestOptions,
  ctx: {
    plan: ApiPlan;
    clean: (t: string) => string;
    baseUrl: string;
    tracesFile: string;
    t0: number;
    budget: number;
  },
) {
  const { plan, clean, baseUrl, tracesFile, t0, budget } = ctx;
  let remaining = plan.routes.filter((r) => !r.skip).map((r) => r.id);
  let running: Launched = opts.running;
  const restarts: ApiResult['restarts'] = [];
  const notes: string[] = [];
  let first: RunnerOut | null = null;
  let stopReason = 'Not reached: the API test time budget ran out.';

  for (let round = 0; round <= 3 && remaining.length; round++) {
    const left = budget - (Date.now() - t0);
    if (left < 10_000) break;
    const ro = await runRound(
      sb,
      round,
      {
        base: baseUrl,
        mongoUrl: opts.mongoUrl,
        cwd: opts.cwd,
        nonce: randomBytes(3).toString('hex') + round,
        password: 'Codelens#Api123',
        routes: plan.routes,
        only: remaining,
        auth: plan.auth,
        userModel: plan.userModel,
        promote: plan.promote,
        requestTimeoutMs: 15_000,
        budgetMs: left,
        traces: tracesFile,
        shimLog: running.shimLog,
        appLog: running.log,
        exitFile: running.exitFile,
      },
      { clean, log: opts.log, remaining: remaining.length },
    );
    first ??= ro;
    if (ro.error) notes.push(`round ${round}: ${ro.error}`);
    if (ro.auth?.promoteError) notes.push(`promoting the test user: ${ro.auth.promoteError}`);
    if (round === 0 && opts.mongoUrl && !ro.collections?.length)
      notes.push('the database snapshot found no collections');
    opts.log?.('api tests finished', {
      round,
      done: ro.done?.length,
      crashedOn: ro.crashedOn,
      error: ro.error,
    });
    const done = new Set(ro.done ?? []);
    if (!ro.crashedOn) {
      remaining = remaining.filter((id) => !done.has(id));
      if (remaining.length && ro.error)
        stopReason = `Not reached: the test runner stopped (${ro.error}).`;
      break;
    }
    // The backend died: restart it and go on after the route that killed it.
    const crashed = ro.crashedOn;
    remaining = remaining.filter((id) => !done.has(id) && id !== crashed.routeId);
    if (!sb.running || round === 3) {
      stopReason = `Not reached: the server crashed on ${describe(plan, crashed.routeId)} and was not restarted again.`;
      restarts.push({ ...crashed, back: false });
      break;
    }
    const restarted = await restartBackend(sb, running, round + 1, opts.running.port);
    running = restarted;
    const back = restarted.state === 'up';
    restarts.push({ ...crashed, back });
    if (!back) {
      stopReason = `Not reached: the server crashed on ${describe(plan, crashed.routeId)} and did not come back.`;
      break;
    }
  }

  return { first, restarts, notes, stopReason };
}

export async function runApiTests(opts: ApiTestOptions): Promise<ApiResult> {
  const t0 = Date.now();
  const sb = opts.sandbox;
  const clean = opts.clean ?? ((t: string) => t);
  const plan: ApiPlan = await apiPlan(opts.manifest, opts.read);
  const budget = opts.budgetMs ?? 8 * 60_000;
  const tracesFile = '/tmp/.codelens-api-traces.jsonl';
  const baseUrl = `http://127.0.0.1:${opts.running.port}`;
  await sb.exec(`rm -f ${tracesFile}`, { timeoutMs: 30_000 });

  const { first, restarts, notes, stopReason } = await runRounds(sb, opts, {
    plan,
    clean,
    baseUrl,
    tracesFile,
    t0,
    budget,
  });

  const text = await sb.readFile(tracesFile, 50_000_000);
  const traces = parseLines<ApiTrace>(clean(text));
  const auth = authSummary(plan, first);
  const routes = plan.routes.map((r) =>
    judgeRoute(r, traces, {
      hasToken: !!auth.tokenFrom,
      loginStatus: auth.login?.status ?? auth.register?.status ?? null,
      notReached: stopReason,
    }),
  );
  explainPrefixMounts(routes, notes);
  return {
    executed: true,
    baseUrl,
    tier: opts.running.tier,
    auth,
    routes,
    traces,
    restarts,
    notes,
    summary: summarize(routes, traces),
    durationMs: Date.now() - t0,
  };
}

const describe = (plan: ApiPlan, id: string) => {
  const r = plan.routes.find((x) => x.id === id);
  return r ? `${r.method} ${r.path}` : id;
};
