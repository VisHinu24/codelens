/**
 * Report findings from API testing (module M5). Every finding cites the requests it is about
 * (`api_trace` evidence: one line of `api-traces.jsonl`) or the code.
 *
 *   - summary: how many routes passed / failed / were not executed;
 *   - auth flow: which routes registered and logged in the test user;
 *   - one finding per route and serious issue (login bypass, unprotected route, password in the
 *     response, server error, crash, unhandled rejection);
 *   - grouped findings: no input validation, duplicate accounts, rejected valid requests,
 *     routes not executed;
 *   - P1 cross-check: frontend calls with no backend route, backend routes the frontend never
 *     calls.
 */
import {
  FindingsBuilder,
  type Evidence,
  type EvidenceId,
  type Finding,
  type FindingCategory,
  type ProjectManifest,
  type Severity,
} from '@codelens/shared';
import type { ApiResult, IssueKind, RouteResult } from './api-test';

const ISSUE: Record<
  IssueKind,
  { severity: Severity; category: FindingCategory; title: string; per: 'route' | 'group' }
> = {
  login_bypass: {
    severity: 'critical',
    category: 'security',
    title: 'Login bypass with a NoSQL operator',
    per: 'route',
  },
  accepts_wrong_password: {
    severity: 'critical',
    category: 'security',
    title: 'Login accepts a wrong password',
    per: 'route',
  },
  unprotected: {
    severity: 'high',
    category: 'security',
    title: 'Protected route answers without a token',
    per: 'route',
  },
  password_leak: {
    severity: 'high',
    category: 'security',
    title: 'Password (or its hash) returned in a response',
    per: 'route',
  },
  crash: {
    severity: 'high',
    category: 'functionality',
    title: 'Request crashed the server',
    per: 'route',
  },
  server_error: {
    severity: 'medium',
    category: 'functionality',
    title: 'Server error (5xx)',
    per: 'route',
  },
  unhandled_rejection: {
    severity: 'medium',
    category: 'functionality',
    title: 'Unhandled error on the server',
    per: 'route',
  },
  duplicate_account: {
    severity: 'medium',
    category: 'functionality',
    title: 'The same email can register twice',
    per: 'group',
  },
  no_validation: {
    severity: 'low',
    category: 'security',
    title: 'No input validation',
    per: 'group',
  },
  stack_trace: {
    severity: 'low',
    category: 'security',
    title: 'Stack traces sent to the client',
    per: 'group',
  },
};

export function apiFindings(
  api: ApiResult,
  manifest: ProjectManifest,
  keys: { traces: string; result: string },
): { findings: Finding[]; evidence: Evidence[] } {
  const fb = new FindingsBuilder({ module: 'M5', stage: 'api_test' });
  const result = () => fb.tool('codelens-api', keys.result);
  const trace = (i: number) => {
    const t = api.traces[i];
    if (!t) return result();
    return fb.trace(keys.traces, i, {
      method: t.request.method,
      path: t.request.url,
      ...('status' in t.response ? { status: t.response.status } : {}),
    });
  };
  const route = (id: string) => manifest.routes.find((r) => r.id === id);
  const code = (r: RouteResult) => {
    const m = route(r.routeId);
    return m ? fb.file(m.handler) : result();
  };
  const name = (r: RouteResult) => `${r.method} ${r.path}`;
  const s = api.summary;

  // Summary.
  if (s.routes) {
    const ev: EvidenceId[] = [result()];
    const firstTrace = api.routes.flatMap((r) => r.cases).find((c) => c.kind === 'valid');
    if (firstTrace) ev.push(trace(firstTrace.trace));
    fb.add({
      ruleId: 'api-summary',
      category: 'functionality',
      severity: !api.executed ? 'medium' : s.fail > s.pass ? 'medium' : 'info',
      title: api.executed
        ? `API tests: ${s.pass} of ${s.routes} routes passed`
        : 'API routes were not tested: the backend was not running',
      detail: api.executed
        ? `${s.routes} routes: ${s.pass} passed, ${s.fail} failed, ${s.notExecuted} not executed. ${s.requests} requests in total${s.p50Ms !== null ? `, median latency ${s.p50Ms} ms` : ''}. ${api.tier === 3 ? 'Run in the CodeLens harness (the app could not start normally). ' : ''}${api.restarts.length ? `The server crashed ${api.restarts.length} time(s) and was restarted.` : ''}`.trim()
        : `${api.reason ?? 'The backend was not running.'} All ${s.routes} routes are listed with their handler, inputs and auth, but none was called.`,
      evidence: ev,
    });
  }

  // Auth flow.
  if (api.executed) {
    const protectedCount = api.routes.filter((r) => r.protected).length;
    const reg = api.auth.register;
    const login = api.auth.login;
    const regTrace = api.routes
      .find((r) => r.routeId === reg?.routeId)
      ?.cases.find((c) => c.kind === 'valid');
    const loginTrace = api.routes
      .find((r) => r.routeId === login?.routeId)
      ?.cases.find((c) => c.kind === 'valid');
    const ev = [regTrace, loginTrace].filter((c) => c).map((c) => trace(c!.trace));
    const desc = (x: typeof reg) => {
      const r = x && route(x.routeId);
      return r ? `${r.method} ${r.path} (${x!.status ?? 'no answer'})` : 'not found';
    };
    if (api.auth.tokenFrom) {
      fb.add({
        ruleId: 'api-auth-flow',
        category: 'functionality',
        severity: 'info',
        title: 'Auth flow works: test user registered and logged in',
        detail: `Register: ${desc(reg)}. Login: ${desc(login)}. The token from ${api.auth.tokenFrom} was reused for ${protectedCount} protected route(s).${api.auth.promoted ? ` The test user was given ${JSON.stringify(api.auth.promoted)} so admin routes could run.` : ''}`,
        evidence: ev.length ? ev : [result()],
      });
    } else if (protectedCount) {
      fb.add({
        ruleId: 'api-auth-flow-failed',
        category: 'functionality',
        severity: 'medium',
        title: 'No working login: protected routes could not be tested',
        detail: `Register: ${desc(reg)}. Login: ${desc(login)}. No token or session cookie came back, so ${protectedCount} protected route(s) were only called without one.`,
        evidence: ev.length ? ev : [result()],
      });
    }
  }

  // Issues.
  const grouped = new Map<IssueKind, Array<{ r: RouteResult; trace: number; detail: string }>>();
  for (const r of api.routes) {
    for (const i of r.issues) {
      const spec = ISSUE[i.kind];
      if (spec.per === 'group') {
        grouped.set(i.kind, [
          ...(grouped.get(i.kind) ?? []),
          { r, trace: i.trace, detail: i.detail },
        ]);
        continue;
      }
      const t = api.traces[i.trace];
      const logLines = t?.server.logLines.slice(0, 6).join('\n');
      fb.add({
        ruleId: `api-${i.kind.replace(/_/g, '-')}`,
        category: spec.category,
        // A 5xx on the valid request is worse than on a malformed one.
        severity: i.kind === 'server_error' && i.case === 'valid' ? 'high' : spec.severity,
        title: `${spec.title}: ${name(r)}`,
        detail: `${i.detail}${logLines ? `\nServer log:\n${logLines}` : ''}`,
        evidence: [trace(i.trace), code(r)],
      });
    }
  }
  for (const [kind, rows] of grouped) {
    const spec = ISSUE[kind];
    fb.add({
      ruleId: `api-${kind.replace(/_/g, '-')}`,
      category: spec.category,
      severity: spec.severity,
      title: `${spec.title} (${rows.length} route${rows.length === 1 ? '' : 's'})`,
      detail: rows
        .slice(0, 15)
        .map((x) => `${name(x.r)}: ${x.detail}`)
        .join('\n'),
      evidence: rows.slice(0, 10).map((x) => trace(x.trace)),
    });
  }

  // Valid requests that came back 4xx: may be the project, may be the generated payload.
  const rejected = api.routes.filter((r) => r.status === 'fail' && r.reason.startsWith('Rejected'));
  if (rejected.length)
    fb.add({
      ruleId: 'api-rejected',
      category: 'functionality',
      severity: 'low',
      title: `Valid requests rejected (${rejected.length} route${rejected.length === 1 ? '' : 's'})`,
      detail: `The request CodeLens built from the schema and handler was refused. Check whether the route works as documented.\n${rejected
        .slice(0, 15)
        .map((r) => `${name(r)}: ${r.reason.replace(/^Rejected the generated valid request /, '')}`)
        .join('\n')}`,
      evidence: rejected
        .slice(0, 10)
        .map((r) => trace(r.cases.find((c) => c.kind === 'valid')!.trace)),
    });

  // Not executed, grouped by reason.
  if (api.executed) {
    const byReason = new Map<string, RouteResult[]>();
    for (const r of api.routes.filter((x) => x.status === 'not_executed'))
      byReason.set(r.reason, [...(byReason.get(r.reason) ?? []), r]);
    for (const [reason, rows] of byReason) {
      const ev = rows
        .slice(0, 10)
        .map((r) => r.cases.find((c) => c.kind === 'valid'))
        .filter((c) => c)
        .map((c) => trace(c!.trace));
      fb.add({
        ruleId: 'api-not-executed',
        category: 'functionality',
        severity: 'info',
        title: `Routes not executed (${rows.length}): ${reason.slice(0, 90)}`,
        detail: rows.slice(0, 20).map(name).join('\n'),
        evidence: ev.length ? ev : rows.slice(0, 10).map(code),
      });
    }
  }

  // P1: frontend ↔ backend.
  const calls = manifest.apiCalls;
  const missing = calls.filter((c) => c.routeId === null && !c.partial);
  for (const c of missing.slice(0, 25))
    fb.add({
      ruleId: 'api-frontend-route-missing',
      category: 'functionality',
      severity: 'medium',
      title: `Frontend calls a route the backend doesn't have: ${c.method} ${c.path}`,
      detail: `The frontend sends ${c.method} ${c.path}, but no Express route matches it.`,
      evidence: [fb.file(c.location)],
    });
  if (manifest.frontend && calls.length) {
    const called = new Set(calls.map((c) => c.routeId).filter(Boolean));
    const unused = manifest.routes.filter(
      (r) => r.mounted && !called.has(r.id) && !/\*|^\/$/.test(r.path) && r.method !== 'ALL',
    );
    if (unused.length)
      fb.add({
        ruleId: 'api-backend-route-unused',
        category: 'architecture',
        severity: 'info',
        title: `Backend routes the frontend never calls (${unused.length})`,
        detail: unused
          .slice(0, 25)
          .map((r) => `${r.method} ${r.path}`)
          .join('\n'),
        evidence: unused.slice(0, 10).map((r) => fb.file(r.declaredAt)),
      });
  }

  return { findings: fb.findings, evidence: fb.evidence };
}
