/**
 * Feature map (no AI): feature → React pages → API routes → models, with runtime status.
 *
 * 1. Each page reaches the API calls made in its component file and the files it imports
 *    (frontend only, a few levels deep, not into other pages); matched calls give its routes.
 * 2. Each route gets a resource key from its path (`/api/products/:id` → `product`), or `auth`
 *    for register / login / logout and auth-like paths. Every route belongs to one feature.
 * 3. A page joins the feature most of its routes belong to; a page with no API calls goes by
 *    its own path. Models come from the routes' handlers and from the resource name.
 * 4. Status: `failed` if any route failed its API test, `worked` if some passed and none failed,
 *    otherwise `not_tested`.
 *
 * The AI only names and describes the features afterwards; the links are computed here.
 */
import { stableId, type Route } from '@codelens/shared';
import { classifier, isFrontendLayer } from './architecture';
import type { FunctionInfo, RouteRunStatus, UnderstandingInput } from './input';

export type FeatureStatus = 'worked' | 'failed' | 'not_tested';

export type FeaturePage = {
  path: string;
  component: string;
  file: string | null;
  line: number | null;
  /** Routes this page calls (directly or through files it imports). */
  routeIds: string[];
};

export type FeatureRoute = {
  id: string;
  method: Route['method'];
  path: string;
  handler: { file: string; line: number | null };
  model: string | null;
  protected: boolean;
  status: RouteRunStatus | 'not_tested';
  reason: string;
  latencyMs: number | null;
  /**
   * True when the route belongs to this feature (its path names the feature's resource). A
   * feature also lists routes its pages call that belong to another feature (`owned: false`).
   * Every route is owned by exactly one feature.
   */
  owned: boolean;
};

export type Feature = {
  id: string;
  /** Resource key the links were grouped by, e.g. `product`, `auth`. */
  key: string;
  name: string;
  description: string | null;
  /** `derived` from the key until the AI names it (then `ai`). */
  nameSource: 'derived' | 'ai';
  pages: FeaturePage[];
  routes: FeatureRoute[];
  models: string[];
  status: FeatureStatus;
  counts: { pass: number; fail: number; notExecuted: number; notTested: number };
};

const AUTH_SEGMENT =
  /^(auth|login|logout|signin|signup|sign-in|sign-up|register|registration|session|sessions|token|tokens|password|forgot-password|reset-password|verify|verify-email|oauth|me|profile-auth)$/i;
const SKIP_SEGMENT = /^(api|v\d+|rest|public|private|admin)$/i;
const AUTH_MW = /protect|auth|verify|jwt|passport|isLogged|requireLogin|ensure/i;

/** `products` → `product`, `categories` → `category`, `addresses` → `address`. */
export function singular(word: string): string {
  const w = word.toLowerCase();
  if (/ies$/.test(w) && w.length > 4) return w.slice(0, -3) + 'y';
  if (/(sses|xes|ches|shes)$/.test(w)) return w.slice(0, -2);
  if (/(ss|us|is)$/.test(w)) return w;
  if (/s$/.test(w) && w.length > 3) return w.slice(0, -1);
  return w;
}

const segments = (path: string) =>
  path
    .split('/')
    .filter(Boolean)
    .filter(
      (s) => !s.startsWith(':') && !s.startsWith('*') && !s.includes('(') && !SKIP_SEGMENT.test(s),
    );

export function routeKey(route: Route, role?: string | null): string {
  if (role) return 'auth';
  const segs = segments(route.path);
  if (segs.some((s) => AUTH_SEGMENT.test(s))) return 'auth';
  const first = segs[0];
  if (!first) return 'root';
  if (/^users?$/i.test(first) && segs[1] && AUTH_SEGMENT.test(segs[1])) return 'auth';
  return singular(first.replace(/[^A-Za-z0-9-]/g, ''));
}

export function pageKey(path: string): string {
  const segs = segments(path);
  if (!segs.length) return 'home';
  if (segs.some((s) => AUTH_SEGMENT.test(s))) return 'auth';
  return singular(segs[0]!.replace(/[^A-Za-z0-9-]/g, ''));
}

const TITLES: Record<string, string> = {
  auth: 'Authentication',
  home: 'Home page',
  root: 'Root API',
};

export const titleOf = (key: string) =>
  TITLES[key] ??
  key
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ');

const MAX_DEPTH = 4;

/** Page paths that name no feature of their own (`/page/:n`, `/dashboard`). */
const GENERIC_PAGE = /^(home|page|index|main|dashboard|app|landing|welcome)$/;

/**
 * Which feature a page belongs to. Its own path first: `/cart` is the Cart feature even when it
 * calls product routes. A path that matches an API resource (`/admin/userlist` → `user`) joins
 * that resource. A generic path (`/`, `/page/:n`) joins the resource it calls most.
 */
export function pageFeature(
  own: string,
  votes: ReadonlyMap<string, number>,
  routeKeys: ReadonlySet<string>,
) {
  if (routeKeys.has(own)) return own;
  const related = [...routeKeys].filter(
    (k) => k !== 'root' && k.length >= 3 && (own.startsWith(k) || k.startsWith(own)),
  );
  if (related.length)
    return related.sort(
      (a, b) => (votes.get(b) ?? 0) - (votes.get(a) ?? 0) || b.length - a.length,
    )[0]!;
  if (GENERIC_PAGE.test(own) && own !== 'home') {
    const best = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    return best?.[0] ?? 'home';
  }
  return own;
}

/** Files a page's component reaches through frontend imports, without entering other pages. */
function reach(
  start: string,
  input: UnderstandingInput,
  isFrontend: (f: string) => boolean,
  pageFiles: Set<string>,
) {
  const seen = new Set([start]);
  let frontier = [start];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length; depth++) {
    const next: string[] = [];
    for (const f of frontier)
      for (const dep of input.importGraph[f] ?? []) {
        if (seen.has(dep) || !isFrontend(dep) || pageFiles.has(dep)) continue;
        seen.add(dep);
        next.push(dep);
      }
    frontier = next;
  }
  return seen;
}

const word = (name: string) => new RegExp(`\\b${name.replace(/[$]/g, '\\$&')}\\b`);

/**
 * The routes a page calls. Calls in the page itself and in components it renders all count. A
 * call in a shared module (Redux actions, an API service) counts only when a reached file uses
 * the function it sits in (`listProducts`), so importing one action doesn't pull in the whole
 * file's API. Without file text, every call in a reached file counts.
 */
function pageCalls(
  page: string | null,
  reached: ReadonlySet<string>,
  callsByFile: ReadonlyMap<string, ReadonlyArray<{ routeId: string; callers: string[] }>>,
  layerOf: (f: string) => string,
  fileText?: (file: string) => string | undefined,
): string[] {
  const out: string[] = [];
  for (const f of reached) {
    const calls = callsByFile.get(f);
    if (!calls) continue;
    const whole = !fileText || f === page || layerOf(f) === 'page' || layerOf(f) === 'component';
    for (const c of calls) {
      if (whole || !c.callers.length) {
        out.push(c.routeId);
        continue;
      }
      const used = [...reached].some(
        (other) => other !== f && c.callers.some((n) => word(n).test(fileText(other) ?? '')),
      );
      if (used) out.push(c.routeId);
    }
  }
  return out;
}

function statusOf(routes: FeatureRoute[]): { status: FeatureStatus; counts: Feature['counts'] } {
  const counts = { pass: 0, fail: 0, notExecuted: 0, notTested: 0 };
  for (const r of routes) {
    if (r.status === 'pass') counts.pass++;
    else if (r.status === 'fail') counts.fail++;
    else if (r.status === 'not_executed') counts.notExecuted++;
    else counts.notTested++;
  }
  const status: FeatureStatus = counts.fail ? 'failed' : counts.pass ? 'worked' : 'not_tested';
  return { status, counts };
}

export function buildFeatureMap(input: UnderstandingInput): Feature[] {
  const m = input.manifest;
  const layerOf = classifier(m);
  const isFrontend = (f: string) => isFrontendLayer(layerOf(f));
  const runs = new Map((input.routeRuns ?? []).map((r) => [r.routeId, r]));
  const modelNames = new Map(m.models.map((x) => [x.name.toLowerCase(), x.name]));

  // Routes → feature keys.
  const routes = new Map<string, Omit<FeatureRoute, 'owned'> & { key: string }>();
  for (const r of m.routes) {
    const run = runs.get(r.id);
    routes.set(r.id, {
      id: r.id,
      key: routeKey(r, input.routeRoles?.[r.id]),
      method: r.method,
      path: r.path,
      handler: { file: r.handler.file, line: r.handler.line ?? null },
      model: input.routeModels?.[r.id] ?? null,
      protected: r.middleware.some((mw) => AUTH_MW.test(mw)),
      status: run?.status ?? 'not_tested',
      reason: run?.reason ?? '',
      latencyMs: run?.latencyMs ?? null,
    });
  }

  // API calls by file, matched to routes, with the named functions each call sits in.
  const namedFns = new Map<string, FunctionInfo[]>();
  for (const f of input.functions)
    if (f.name !== '<anonymous>') namedFns.set(f.file, [...(namedFns.get(f.file) ?? []), f]);
  const callsByFile = new Map<string, Array<{ routeId: string; callers: string[] }>>();
  for (const c of m.apiCalls) {
    if (!c.routeId || !routes.has(c.routeId)) continue;
    const line = c.location.line ?? 0;
    // Names the call is made through (an RTK Query endpoint's hooks), else the functions around it.
    const callers = c.callers?.length
      ? c.callers
      : (namedFns.get(c.location.file) ?? [])
          .filter((f) => f.line <= line && line < f.line + f.lines)
          .map((f) => f.name);
    callsByFile.set(c.location.file, [
      ...(callsByFile.get(c.location.file) ?? []),
      { routeId: c.routeId, callers },
    ]);
  }

  const pageFiles = new Set(m.pages.map((p) => p.componentFile).filter((f): f is string => !!f));
  const groups = new Map<string, { pages: FeaturePage[]; routeIds: Set<string> }>();
  const group = (key: string) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { pages: [], routeIds: new Set() }));
    return g;
  };

  for (const r of routes.values()) group(r.key).routeIds.add(r.id);
  const routeKeys = new Set([...routes.values()].map((r) => r.key));

  for (const p of m.pages) {
    const file = p.componentFile && input.lineCounts.has(p.componentFile) ? p.componentFile : null;
    const reached = file ? reach(file, input, isFrontend, pageFiles) : new Set<string>();
    const routeIds = [
      ...new Set(pageCalls(file, reached, callsByFile, layerOf, input.fileText)),
    ].sort();
    const votes = new Map<string, number>();
    for (const id of routeIds) {
      const k = routes.get(id)!.key;
      votes.set(k, (votes.get(k) ?? 0) + 1);
    }
    group(pageFeature(pageKey(p.path), votes, routeKeys)).pages.push({
      path: p.path,
      component: p.component,
      file,
      line: p.location.line ?? null,
      routeIds,
    });
  }

  const features: Feature[] = [];
  for (const [key, g] of groups) {
    // Its own routes, plus the routes its pages call.
    const ids = new Set([...g.routeIds, ...g.pages.flatMap((p) => p.routeIds)]);
    const fr: FeatureRoute[] = [...ids].map((id) => {
      const r = routes.get(id)!;
      return {
        id: r.id,
        method: r.method,
        path: r.path,
        handler: r.handler,
        model: r.model,
        protected: r.protected,
        status: r.status,
        reason: r.reason,
        latencyMs: r.latencyMs,
        owned: r.key === key,
      };
    });
    fr.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
    const models = new Set(fr.map((r) => r.model).filter((x): x is string => !!x));
    const byName =
      modelNames.get(key) ??
      modelNames.get(`${key}s`) ??
      (key === 'auth' ? modelNames.get('user') : undefined);
    if (byName) models.add(byName);
    const { status, counts } = statusOf(fr);
    features.push({
      id: stableId('f', key),
      key,
      name: titleOf(key),
      description: null,
      nameSource: 'derived',
      pages: g.pages.sort((a, b) => a.path.localeCompare(b.path)),
      routes: fr,
      models: [...models].sort(),
      status,
      counts,
    });
  }
  // Biggest features first; pages-only features (no API) last.
  const owned = (f: Feature) => f.routes.filter((r) => r.owned).length;
  return features.sort(
    (a, b) =>
      owned(b) - owned(a) ||
      b.routes.length - a.routes.length ||
      b.pages.length - a.pages.length ||
      a.key.localeCompare(b.key),
  );
}
