/**
 * Frontend HTTP calls (fetch, axios, axios instances) and the backend route each one maps to.
 * URLs become path patterns: `${BASE}/api/posts/${id}` → `/api/posts/:param`.
 */
import { stableId, type ApiCall, type Route } from '@codelens/shared';
import { keyName, lineOf, memberPath, stringValue, unwrap, walk, type t } from './ast';
import type { ModuleIndex } from './modules';
import { joinPaths, routeSegments } from './routes';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

type Pattern = { path: string; partial: boolean };

/**
 * Turns a URL expression into a path pattern. Unknown leading parts (base URLs) are dropped.
 * `relative`: a path without a leading slash is still a URL (RTK Query's `query: () => 'posts'`).
 */
export function urlPattern(
  n: t.Node | null | undefined,
  consts: Map<string, string>,
  relative = false,
): Pattern | null {
  if (!n) return null;
  const parts: Array<string | null> = [];
  const collect = (node: t.Node) => {
    const u = unwrap(node);
    const s = stringValue(u, consts);
    if (s !== null) parts.push(s);
    else if (u.type === 'TemplateLiteral') {
      u.quasis.forEach((q, i) => {
        parts.push(q.value.cooked ?? q.value.raw);
        const e = u.expressions[i];
        if (e) collect(e as t.Node);
      });
    } else if (u.type === 'BinaryExpression' && u.operator === '+') {
      collect(u.left);
      collect(u.right);
    } else parts.push(null); // dynamic piece
  };
  collect(n);

  // Leading dynamic pieces are a base URL we can't see.
  let partial = false;
  while (parts.length && (parts[0] === null || parts[0] === '')) {
    if (parts[0] === null) partial = true;
    parts.shift();
  }
  if (!parts.length) return null;
  let text = parts.map((p) => (p === null ? ':param' : p)).join('');
  if (!/^(https?:\/\/|\/)/.test(text) && !partial && !text.startsWith('api') && !relative)
    return null; // not a URL
  text = text.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '');
  // ":param" glued to text (e.g. "/users/:param:param") or mid-segment dynamic → one param segment
  const path = joinPaths(
    ...text
      .split('/')
      .filter(Boolean)
      .map((seg) => (seg.includes(':param') ? ':param' : seg)),
  );
  return { path, partial };
}

/** Prefix from `axios.create({ baseURL })`: '/api' from 'http://localhost:5000/api'; '' if unknown. */
function basePrefix(config: t.Node | undefined, consts: Map<string, string>): Pattern {
  const obj = config ? unwrap(config) : null;
  if (obj?.type !== 'ObjectExpression') return { path: '', partial: false };
  for (const p of obj.properties) {
    if (p.type === 'ObjectProperty' && keyName(p.key) === 'baseURL') {
      const pat = urlPattern(p.value as t.Node, consts);
      return pat
        ? { path: pat.path === '/' ? '' : pat.path, partial: pat.partial }
        : { path: '', partial: true };
    }
  }
  return { path: '', partial: false };
}

function methodFromOptions(n: t.Node | undefined, consts: Map<string, string>): string | null {
  const obj = n ? unwrap(n) : null;
  if (obj?.type !== 'ObjectExpression') return null;
  for (const p of obj.properties) {
    if (p.type === 'ObjectProperty' && keyName(p.key) === 'method')
      return stringValue(p.value as t.Node, consts);
  }
  return null;
}

/** Best backend route for a call: exact segment match first, then suffix match for partial URLs. */
export function matchRoute(
  method: string,
  path: string,
  partial: boolean,
  routes: Route[],
): Route | null {
  const call = routeSegments(path);
  const ok = (r: Route) => r.method === method || r.method === 'ALL';
  const segMatch = (a: string, b: string) => a === ':' || b === ':' || a === b;
  const score = (r: Route) => routeSegments(r.path).filter((s) => s === ':').length;
  const exact = routes.filter((r) => {
    const rs = routeSegments(r.path);
    return ok(r) && rs.length === call.length && rs.every((s, i) => segMatch(s, call[i]!));
  });
  if (exact.length) return exact.sort((a, b) => score(a) - score(b))[0]!;
  // Unknown base URL (or a proxy prefix): the call's segments match the end of the route.
  const suffix = routes.filter((r) => {
    const rs = routeSegments(r.path);
    if (!ok(r) || rs.length <= call.length || call.length === 0) return false;
    const tail = rs.slice(rs.length - call.length);
    return tail.every((s, i) => segMatch(s, call[i]!)) && (partial || call.length >= 2);
  });
  return suffix.sort((a, b) => score(a) - score(b))[0] ?? null;
}

/** A file's string constants plus the ones it imports by name (`USERS_URL` from constants.js). */
function constsWithImports(index: ModuleIndex, file: string): Map<string, string> {
  const mod = index.modules.get(file)!;
  const out = new Map(mod.consts);
  for (const [local, b] of mod.imports) {
    if (out.has(local) || b.imported === '*' || b.imported === 'default') continue;
    const target = index.resolve(file, b.source);
    const found = target ? index.findExport(target, b.imported) : null;
    const value = found
      ? index.modules.get(found.file)?.consts.get(found.entry.local ?? found.name)
      : undefined;
    if (value !== undefined) out.set(local, value);
  }
  return out;
}

const RTK_KINDS = new Set(['query', 'mutation']);
const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What an RTK Query endpoint's `query` option returns: a URL, or `{ url, method }`. */
function rtkRequest(def: t.ObjectExpression): { url: t.Node; method: t.Node | null } | null {
  const q = def.properties.find(
    (p): p is t.ObjectProperty | t.ObjectMethod =>
      (p.type === 'ObjectProperty' || p.type === 'ObjectMethod') && keyName(p.key) === 'query',
  );
  if (!q) return null;
  const fn = q.type === 'ObjectMethod' ? q : unwrap(q.value as t.Node);
  if (
    fn.type !== 'ArrowFunctionExpression' &&
    fn.type !== 'FunctionExpression' &&
    fn.type !== 'ObjectMethod'
  )
    return null;
  let ret: t.Node | null = null;
  if (fn.body.type === 'BlockStatement') {
    const r = fn.body.body.find((s): s is t.ReturnStatement => s.type === 'ReturnStatement');
    ret = r?.argument ?? null;
  } else ret = fn.body;
  if (!ret) return null;
  const r = unwrap(ret);
  if (r.type !== 'ObjectExpression') return { url: r, method: null };
  const prop = (k: string) =>
    (
      r.properties.find((p) => p.type === 'ObjectProperty' && keyName(p.key) === k) as
        t.ObjectProperty | undefined
    )?.value as t.Node | undefined;
  const url = prop('url');
  return url ? { url, method: prop('method') ?? null } : null;
}

/**
 * RTK Query endpoints (`endpoints: (builder) => ({ login: builder.mutation({ query }) })`), each
 * an API call made through the hooks RTK generates (`useLoginMutation`), so pages that use a
 * hook reach its route. The base is the project's `fetchBaseQuery({ baseUrl })` when it has one.
 */
function extractRtkCalls(
  index: ModuleIndex,
  files: string[],
  routes: Route[],
  calls: Map<string, ApiCall>,
) {
  const bases = new Set<string>();
  let unknownBase = false;
  for (const file of files) {
    const mod = index.modules.get(file);
    if (!mod) continue;
    walk(mod.ast.program, (n) => {
      if (n.type !== 'CallExpression') return;
      const name = memberPath(unwrap(n.callee))?.split('.').pop();
      const cfg = n.arguments[0] ? unwrap(n.arguments[0] as t.Node) : null;
      if (name !== 'fetchBaseQuery' || cfg?.type !== 'ObjectExpression') return;
      const v = (
        cfg.properties.find((p) => p.type === 'ObjectProperty' && keyName(p.key) === 'baseUrl') as
          t.ObjectProperty | undefined
      )?.value as t.Node | undefined;
      if (!v) return;
      const consts = constsWithImports(index, file);
      if (stringValue(v, consts) === '') bases.add('');
      else {
        const pat = urlPattern(v, consts);
        if (pat && !pat.partial) bases.add(pat.path === '/' ? '' : pat.path);
        else unknownBase = true;
      }
    });
  }
  const base: Pattern =
    bases.size <= 1 && !unknownBase
      ? { path: [...bases][0] ?? '', partial: false }
      : { path: '', partial: true };

  for (const file of files) {
    const mod = index.modules.get(file);
    if (!mod) continue;
    let consts: Map<string, string> | null = null;
    walk(mod.ast.program, (n) => {
      if (n.type !== 'ObjectProperty' || keyName(n.key) !== 'endpoints') return;
      const fn = unwrap(n.value as t.Node);
      if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return;
      const builder = fn.params[0];
      if (builder?.type !== 'Identifier') return;
      walk(fn.body, (e) => {
        if (e.type !== 'ObjectProperty') return;
        const endpoint = keyName(e.key);
        const call = unwrap(e.value as t.Node);
        if (!endpoint || call.type !== 'CallExpression') return;
        const callee = unwrap(call.callee);
        if (
          callee.type !== 'MemberExpression' ||
          callee.computed ||
          callee.property.type !== 'Identifier' ||
          !RTK_KINDS.has(callee.property.name) ||
          unwrap(callee.object).type !== 'Identifier' ||
          (unwrap(callee.object) as t.Identifier).name !== builder.name
        )
          return;
        const def = call.arguments[0] ? unwrap(call.arguments[0] as t.Node) : null;
        const req = def?.type === 'ObjectExpression' ? rtkRequest(def) : null;
        if (!req) return;
        consts ??= constsWithImports(index, file);
        const pat = urlPattern(req.url, consts, true);
        if (!pat) return;
        const kind = callee.property.name;
        const declared = req.method ? stringValue(req.method, consts) : null;
        // RTK sends GET unless told otherwise; a mutation with a dynamic method is almost never one.
        const method = (
          declared ?? (req.method && kind === 'mutation' ? 'POST' : 'GET')
        ).toUpperCase() as ApiCall['method'];
        if (!HTTP_METHODS.has(method.toLowerCase())) return;
        const path = joinPaths(base.path, pat.path);
        const partial = pat.partial || base.partial;
        const route = matchRoute(method, path, partial, routes);
        const hook = capitalise(endpoint);
        const callers =
          kind === 'query' ? [`use${hook}Query`, `useLazy${hook}Query`] : [`use${hook}Mutation`];
        const id = stableId('c', method, path, file, lineOf(call));
        calls.set(id, {
          id,
          method,
          path,
          partial,
          location: { file, line: lineOf(call) },
          routeId: route?.id ?? null,
          callers,
        });
      });
      return 'skip';
    });
  }
}

export function extractApiCalls(index: ModuleIndex, files: string[], routes: Route[]): ApiCall[] {
  // axios instances: file#local → base prefix
  const instances = new Map<string, Pattern>();
  const axiosNames = new Map<string, Set<string>>();
  for (const file of files) {
    const mod = index.modules.get(file);
    if (!mod) continue;
    const names = new Set<string>();
    for (const [local, b] of mod.imports)
      if (b.source === 'axios' && (b.imported === 'default' || b.imported === '*'))
        names.add(local);
    axiosNames.set(file, names);
    walk(mod.ast.program, (n) => {
      if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) {
        const init = unwrap(n.init);
        if (init.type === 'CallExpression' && memberPath(init.callee)?.endsWith('.create')) {
          const obj = memberPath(init.callee)!.split('.')[0]!;
          if (names.has(obj))
            instances.set(
              `${file}#${n.id.name}`,
              basePrefix(init.arguments[0] as t.Node, mod.consts),
            );
        }
      }
    });
    // export default axios.create({...})
    const def = mod.exports.get('default');
    const defNode = def?.node ? unwrap(def.node) : null;
    if (defNode?.type === 'CallExpression' && memberPath(defNode.callee)?.endsWith('.create')) {
      instances.set(`${file}#default`, basePrefix(defNode.arguments[0] as t.Node, mod.consts));
    }
  }

  /** Base for a callee object, or null if it isn't axios / an axios instance. */
  const clientBase = (file: string, name: string): Pattern | null => {
    if (axiosNames.get(file)?.has(name)) return { path: '', partial: false };
    const local = instances.get(`${file}#${name}`);
    if (local) return local;
    const binding = index.modules.get(file)?.imports.get(name);
    if (!binding) return null;
    const target = index.resolve(file, binding.source);
    if (!target) return null;
    const found = index.findExport(target, binding.imported);
    if (!found) return null;
    return instances.get(`${found.file}#${found.entry.local ?? found.name}`) ?? null;
  };

  const calls = new Map<string, ApiCall>();
  for (const file of files) {
    const mod = index.modules.get(file);
    if (!mod) continue;
    walk(mod.ast.program, (n) => {
      if (n.type !== 'CallExpression') return;
      const callee = unwrap(n.callee);
      let method: string | null = null;
      let urlNode: t.Node | undefined;
      let base: Pattern = { path: '', partial: false };

      if (callee.type === 'Identifier' && callee.name === 'fetch') {
        urlNode = n.arguments[0] as t.Node;
        method = methodFromOptions(n.arguments[1] as t.Node, mod.consts) ?? 'GET';
      } else if (memberPath(callee) === 'window.fetch') {
        urlNode = n.arguments[0] as t.Node;
        method = methodFromOptions(n.arguments[1] as t.Node, mod.consts) ?? 'GET';
      } else if (
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        callee.property.type === 'Identifier'
      ) {
        const obj = unwrap(callee.object);
        const prop = callee.property.name;
        if (obj.type !== 'Identifier' || !HTTP_METHODS.has(prop)) return;
        const b = clientBase(file, obj.name);
        if (!b) return;
        base = b;
        method = prop.toUpperCase();
        urlNode = n.arguments[0] as t.Node;
      } else if (callee.type === 'Identifier') {
        // axios({ url, method }) / api({ url, method })
        const b = clientBase(file, callee.name);
        const cfg = n.arguments[0] ? unwrap(n.arguments[0] as t.Node) : null;
        if (!b || cfg?.type !== 'ObjectExpression') return;
        base = b;
        method = methodFromOptions(cfg, mod.consts) ?? 'GET';
        urlNode = (
          cfg.properties.find((p) => p.type === 'ObjectProperty' && keyName(p.key) === 'url') as
            t.ObjectProperty | undefined
        )?.value as t.Node | undefined;
      } else return;

      const pat = urlPattern(urlNode, mod.consts);
      if (!pat || !method) return;
      const absolute = urlNode && /^https?:\/\//.test(stringValue(urlNode, mod.consts) ?? '');
      const path = absolute ? pat.path : joinPaths(base.path, pat.path);
      const partial = pat.partial || (base.partial && !absolute);
      const m = method.toUpperCase() as ApiCall['method'];
      const route = matchRoute(m, path, partial, routes);
      const id = stableId('c', m, path, file, lineOf(n));
      calls.set(id, {
        id,
        method: m,
        path,
        partial,
        location: { file, line: lineOf(n) },
        routeId: route?.id ?? null,
      });
    });
  }
  extractRtkCalls(index, files, routes, calls);
  return [...calls.values()];
}
