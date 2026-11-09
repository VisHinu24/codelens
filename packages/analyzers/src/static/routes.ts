/**
 * Express route extraction.
 *
 * 1. Find apps (`express()`) and routers (`express.Router()`, `Router()`), plus
 *    "route functions" (`module.exports = (app) => { app.get(...) }`).
 * 2. Record each router's routes, router-level middleware and mounts
 *    (`x.use(prefix, mw..., router)`), resolving mounted routers across files.
 * 3. Walk from every app to compute full paths and middleware chains.
 */
import { stableId, type Route, type SourceRef } from '@codelens/shared';
import {
  endLineOf,
  isFunctionNode,
  lineOf,
  memberPath,
  requireSource,
  stringValue,
  unwrap,
  walk,
  type t,
} from './ast';
import type { ModuleIndex, ModuleInfo } from './modules';

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all']);

type RawRoute = {
  method: string;
  path: string;
  middleware: string[];
  start: number;
  declaredAt: SourceRef;
  handler: SourceRef;
};
type MountTarget = { kind: 'expr'; node: t.Node } | { kind: 'key'; key: string };
type Mount = {
  /** File the `use()` call is in (may differ from the router's file when the app is imported). */
  file: string;
  prefix: string;
  middleware: string[];
  start: number;
  targets: MountTarget[];
  line: number;
};

type RouterNode = {
  key: string;
  file: string;
  kind: 'app' | 'router' | 'fn';
  /** `x.use(mw)` entries; `prefix` set for `x.use('/path', mw)` (applies under that path only). */
  middleware: Array<{ name: string; start: number; prefix?: string }>;
  routes: RawRoute[];
  mounts: Mount[];
};

export type RouteExtraction = {
  routes: Route[];
  apps: number;
  routers: number;
  /** `app.use('/x', something)` where `something` couldn't be resolved to a router. */
  unresolvedMounts: Array<SourceRef & { target: string }>;
};

/** Joins URL paths: `/api` + `/users/` → `/api/users`. */
export function joinPaths(...parts: string[]) {
  const joined = `/${parts.join('/')}`.replace(/\/+/g, '/');
  return joined.length > 1 ? joined.replace(/\/$/, '') : joined;
}

function expressNames(mod: ModuleInfo) {
  const express = new Set<string>();
  const routerFactories = new Set<string>();
  for (const [local, b] of mod.imports) {
    if (b.source !== 'express') continue;
    if (b.imported === 'default' || b.imported === '*') express.add(local);
    if (b.imported === 'Router') routerFactories.add(local);
  }
  return { express, routerFactories };
}

/** Is `node` a call to `require('express')`? */
const isRequireExpress = (node: t.Node) => requireSource(node) === 'express';

function classifyCreation(
  init: t.Node,
  names: ReturnType<typeof expressNames>,
): 'app' | 'router' | null {
  const node = unwrap(init);
  if (node.type !== 'CallExpression' && node.type !== 'NewExpression') return null;
  const callee = unwrap(node.callee);
  if (callee.type === 'Identifier') {
    if (names.express.has(callee.name)) return 'app';
    if (names.routerFactories.has(callee.name)) return 'router';
  }
  if (callee.type === 'CallExpression' && isRequireExpress(callee)) return 'app'; // require('express')()
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier'
  ) {
    const obj = unwrap(callee.object);
    const isExpress =
      (obj.type === 'Identifier' && names.express.has(obj.name)) || isRequireExpress(obj);
    if (isExpress && callee.property.name === 'Router') return 'router';
  }
  return null;
}

/** Name to show for a middleware argument: `protect`, `auth.verify`, `authorize` (from `authorize('admin')`). */
function middlewareName(n: t.Node): string {
  const node = unwrap(n);
  if (node.type === 'CallExpression') return middlewareName(node.callee);
  if (isFunctionNode(node)) return '<inline>';
  return memberPath(node) ?? '<expr>';
}

/** Flattens `[a, b]` arrays of handlers (Express accepts them). */
const flatten = (args: t.Node[]) =>
  args.flatMap((a) =>
    a.type === 'ArrayExpression' ? (a.elements.filter(Boolean) as t.Node[]) : [a],
  );

/** Apps, routers and route functions found so far, with helpers that resolve references to them. */
function createRouteGraph(index: ModuleIndex) {
  const nodes = new Map<string, RouterNode>();
  const unresolvedMounts: RouteExtraction['unresolvedMounts'] = [];
  const fileAliases = new Map<string, Map<string, string>>(); // file → local name → router key
  const fnBodies = new Map<string, Array<{ fn: t.Node; param: string; key: string }>>();

  const add = (key: string, file: string, kind: RouterNode['kind']) => {
    if (!nodes.has(key))
      nodes.set(key, { key, file, kind, middleware: [], routes: [], mounts: [] });
    return nodes.get(key)!;
  };

  const routerKeyForExport = (file: string, name: string): string | null => {
    const found = index.findExport(file, name);
    if (!found) return null;
    const { entry } = found;
    if (entry.local) {
      const key = fileAliases.get(found.file)?.get(entry.local);
      if (key) return key;
    }
    const fnKey = `${found.file}#fn:${found.name}`;
    if (fnBodies.get(found.file)?.some((f) => f.key === fnKey)) return fnKey;
    return null;
  };

  /** Resolves a mount target expression in `file` to a router key. */
  const routerKeyFor = (file: string, expr: t.Node): string | null => {
    const node = unwrap(expr);
    const mod = index.modules.get(file);
    if (!mod) return null;
    if (node.type === 'Identifier') {
      const local = fileAliases.get(file)?.get(node.name);
      if (local) return local;
      const binding = mod.imports.get(node.name);
      if (!binding) return null;
      const target = index.resolve(file, binding.source);
      return target && binding.imported !== '*'
        ? routerKeyForExport(target, binding.imported)
        : null;
    }
    const req = requireSource(node);
    if (req) {
      const target = index.resolve(file, req);
      return target ? routerKeyForExport(target, 'default') : null;
    }
    if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
      const obj = unwrap(node.object);
      const src =
        requireSource(obj) ??
        (obj.type === 'Identifier' ? mod.imports.get(obj.name)?.source : undefined);
      const target = src ? index.resolve(file, src) : null;
      return target ? routerKeyForExport(target, node.property.name) : null;
    }
    return null;
  };

  const handlerRef = (file: string, n: t.Node, fallback: SourceRef): SourceRef => {
    let node = unwrap(n);
    // asyncHandler(fn) / catchAsync(getUser): look inside the wrapper
    for (let i = 0; i < 3 && node.type === 'CallExpression'; i++) {
      const inner = node.arguments.find((a) => {
        const u = unwrap(a);
        return isFunctionNode(u) || u.type === 'Identifier' || u.type === 'MemberExpression';
      });
      if (!inner) break;
      node = unwrap(inner);
    }
    if (isFunctionNode(node)) return { file, line: lineOf(node), endLine: endLineOf(node) };
    if (node.type === 'Identifier') return index.locate(file, node.name) ?? fallback;
    if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
      const obj = unwrap(node.object);
      if (obj.type === 'Identifier')
        return index.locate(file, obj.name, node.property.name) ?? fallback;
    }
    return fallback;
  };

  return {
    index,
    nodes,
    unresolvedMounts,
    fileAliases,
    fnBodies,
    add,
    routerKeyForExport,
    routerKeyFor,
    handlerRef,
  };
}
type RouteGraph = ReturnType<typeof createRouteGraph>;

/** Pass 1: registers a file's apps, routers and exported route functions. */
function registerRouters(g: RouteGraph, file: string) {
  const { index, fileAliases, fnBodies, add } = g;
  const mod = index.modules.get(file);
  if (!mod) return;
  const names = expressNames(mod);
  const aliases = new Map<string, string>();
  walk(mod.ast.program, (n) => {
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) {
      const kind = classifyCreation(n.init, names);
      if (kind) {
        const key = `${file}#${n.id.name}`;
        add(key, file, kind);
        aliases.set(n.id.name, key);
      }
    }
  });
  fileAliases.set(file, aliases);

  // Exported functions taking the app/router as first parameter.
  const fns: Array<{ fn: t.Node; param: string; key: string }> = [];
  for (const [exportName, entry] of mod.exports) {
    let fn: t.Node | null | undefined = entry.node;
    if (!fn && entry.local) fn = mod.decls.get(entry.local)?.node;
    if (!fn) continue;
    fn = unwrap(fn);
    if (!isFunctionNode(fn)) continue;
    const p = fn.params[0];
    if (!p || p.type !== 'Identifier' || aliases.has(p.name)) continue;
    // Only a route function if it registers routes on that parameter (not `(req, res, next)` middleware).
    const param = p.name;
    let registersRoutes = false;
    walk(fn.body, (n) => {
      if (registersRoutes) return 'skip';
      if (
        n.type === 'CallExpression' &&
        n.callee.type === 'MemberExpression' &&
        n.callee.object.type === 'Identifier' &&
        n.callee.object.name === param &&
        n.callee.property.type === 'Identifier' &&
        (METHODS.has(n.callee.property.name) ||
          n.callee.property.name === 'use' ||
          n.callee.property.name === 'route')
      ) {
        registersRoutes = true;
      }
    });
    if (!registersRoutes) continue;
    const key = `${file}#fn:${exportName}`;
    fns.push({ fn, param, key });
  }
  fnBodies.set(file, fns);
}

/** Pass 2 for one call tree: routes, router middleware and mounts. */
function scanCalls(
  g: RouteGraph,
  file: string,
  root: t.Node,
  aliases: Map<string, string>,
  skip: Set<t.Node>,
) {
  const { index, nodes, routerKeyFor, handlerRef } = g;
  const mod = index.modules.get(file)!;
  const routerOf = (expr: t.Node): { key: string; routePath: string | null } | null => {
    const node = unwrap(expr);
    if (node.type === 'Identifier') {
      const key = aliases.get(node.name);
      return key ? { key, routePath: null } : null;
    }
    // router.route('/x').get(...).post(...)
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' &&
      node.callee.property.type === 'Identifier'
    ) {
      const prop = node.callee.property.name;
      if (prop === 'route') {
        const base = routerOf(node.callee.object);
        const p = stringValue(node.arguments[0], mod.consts);
        return base && p !== null ? { key: base.key, routePath: p } : null;
      }
      if (METHODS.has(prop)) {
        const base = routerOf(node.callee.object);
        return base?.routePath != null ? base : null;
      }
    }
    return null;
  };

  walk(root, (n) => {
    if (skip.has(n)) return 'skip';
    if (n.type !== 'CallExpression') return;
    const callee = unwrap(n.callee);

    // routeFn(app) / require('./routes')(app)
    if (callee.type === 'Identifier' || requireSource(callee)) {
      const appArg = n.arguments.find((a) => a.type === 'Identifier' && aliases.has(a.name)) as
        t.Identifier | undefined;
      if (appArg) {
        const targetKey = routerKeyFor(file, callee);
        if (targetKey?.includes('#fn:')) {
          nodes.get(aliases.get(appArg.name)!)!.mounts.push({
            file,
            prefix: '',
            middleware: [],
            start: n.start ?? 0,
            targets: [{ kind: 'key', key: targetKey }],
            line: lineOf(n),
          });
        }
      }
      return;
    }

    if (
      callee.type !== 'MemberExpression' ||
      callee.computed ||
      callee.property.type !== 'Identifier'
    )
      return;
    const method = callee.property.name;
    const base = routerOf(callee.object);
    if (!base) return;
    const router = nodes.get(base.key)!;
    const args = n.arguments as t.Node[];
    const at: SourceRef = { file, line: lineOf(n) };

    if (METHODS.has(method)) {
      let path = base.routePath;
      let rest = args;
      if (path === null) {
        path = stringValue(args[0], mod.consts);
        rest = args.slice(1);
        if (path === null || rest.length === 0) return; // app.get('port') etc.
      }
      const handlers = flatten(rest);
      const last = handlers.at(-1);
      if (!last) return;
      router.routes.push({
        method: method.toUpperCase(),
        path,
        middleware: handlers.slice(0, -1).map(middlewareName),
        start: n.start ?? 0,
        declaredAt: at,
        handler: handlerRef(file, last, at),
      });
      return;
    }

    if (method === 'use') {
      const prefix = stringValue(args[0], mod.consts);
      const rest = flatten(prefix !== null ? args.slice(1) : args);
      const middleware: string[] = [];
      const targets: MountTarget[] = [];
      for (const a of rest) {
        const u = unwrap(a);
        const looksLikeRouter =
          u.type === 'Identifier' || u.type === 'MemberExpression' || requireSource(u) !== null;
        if (looksLikeRouter && !(u.type === 'CallExpression' && !requireSource(u))) {
          targets.push({ kind: 'expr', node: u });
        } else {
          middleware.push(middlewareName(u));
        }
      }
      if (targets.length === 0) {
        for (const m of middleware) {
          router.middleware.push({ name: m, start: n.start ?? 0, prefix: prefix ?? undefined });
        }
      } else {
        router.mounts.push({
          file,
          prefix: prefix ?? '',
          middleware,
          start: n.start ?? 0,
          targets,
          line: lineOf(n),
        });
      }
    }
  });
}

/** Pass 2 for one file: the file's own calls, then each route function's body. */
function scanFile(g: RouteGraph, file: string) {
  const { index, fileAliases, fnBodies, add, routerKeyFor } = g;
  const mod = index.modules.get(file);
  if (!mod) return;
  const fns = fnBodies.get(file) ?? [];
  // `import { app } from './socket'` / `const router = require('./routes')`: same app/router as there.
  const aliases = new Map(fileAliases.get(file)!);
  for (const local of mod.imports.keys()) {
    if (aliases.has(local)) continue;
    const key = routerKeyFor(file, { type: 'Identifier', name: local } as t.Identifier);
    if (key && !key.includes('#fn:')) aliases.set(local, key);
  }
  scanCalls(g, file, mod.ast.program, aliases, new Set(fns.map((f) => f.fn)));
  for (const f of fns) {
    add(f.key, file, 'fn');
    const fnAliases = new Map(aliases);
    fnAliases.set(f.param, f.key);
    scanCalls(g, file, f.fn, fnAliases, new Set());
  }
}

/** Resolves mount targets; identifiers that aren't routers are middleware after all. */
function resolveMounts(g: RouteGraph) {
  const { nodes, unresolvedMounts, routerKeyFor } = g;
  for (const node of nodes.values()) {
    for (const mount of node.mounts) {
      const resolved: MountTarget[] = [];
      for (const t of mount.targets) {
        if (t.kind === 'key') {
          resolved.push(t);
          continue;
        }
        const key = routerKeyFor(mount.file, t.node);
        if (key) resolved.push({ kind: 'key', key });
        else if (resolved.length === 0 && t === mount.targets.at(-1) && mount.prefix) {
          // Last argument of `use('/x', ...)` that we can't resolve: likely a router we can't see.
          unresolvedMounts.push({
            file: mount.file,
            line: mount.line,
            target: middlewareName(t.node),
          });
        } else if (mount.prefix) {
          mount.middleware.push(middlewareName(t.node));
        } else {
          node.middleware.push({ name: middlewareName(t.node), start: mount.start });
        }
      }
      mount.targets = resolved;
    }
  }
}

/** Walks from every app to full paths; routers no app reaches are kept, flagged as unmounted. */
function flattenRoutes(g: RouteGraph): RouteExtraction {
  const { nodes, unresolvedMounts } = g;
  const out = new Map<string, Route>();
  const visited = new Set<string>();
  const emit = (r: RawRoute, path: string, middleware: string[], mounted: boolean) => {
    const id = stableId('r', r.method, path, r.declaredAt.file, r.declaredAt.line ?? 0);
    if (!out.has(id)) {
      out.set(id, {
        id,
        method: r.method as Route['method'],
        path,
        middleware,
        handler: r.handler,
        declaredAt: r.declaredAt,
        mounted,
      });
    }
  };
  /** Router middleware registered before `start` that applies to `localPath`. */
  const before = (node: RouterNode, start: number, localPath: string) =>
    node.middleware
      .filter((m) => m.start < start && (!m.prefix || pathUnder(localPath, m.prefix)))
      .map((m) => m.name);

  const visit = (key: string, prefix: string, inherited: string[], stack: string[]) => {
    const node = nodes.get(key);
    if (!node || stack.includes(key) || stack.length > 12) return;
    visited.add(key);
    for (const r of node.routes) {
      emit(
        r,
        joinPaths(prefix, r.path),
        [...inherited, ...before(node, r.start, r.path), ...r.middleware],
        true,
      );
    }
    for (const m of node.mounts) {
      for (const t of m.targets) {
        if (t.kind !== 'key') continue;
        visit(
          t.key,
          joinPaths(prefix, m.prefix),
          [...inherited, ...before(node, m.start, m.prefix), ...m.middleware],
          [...stack, key],
        );
      }
    }
  };
  const apps = [...nodes.values()].filter((n) => n.kind === 'app');
  for (const app of apps) visit(app.key, '', [], []);

  // Routers we never reached from an app: keep their routes, flagged as unmounted.
  for (const node of nodes.values()) {
    if (visited.has(node.key)) continue;
    for (const r of node.routes) {
      emit(r, joinPaths(r.path), [...before(node, r.start, r.path), ...r.middleware], false);
    }
  }

  const routes = [...out.values()].sort(
    (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
  );
  return { routes, apps: apps.length, routers: nodes.size - apps.length, unresolvedMounts };
}

export function extractRoutes(index: ModuleIndex, backendFiles: string[]): RouteExtraction {
  const g = createRouteGraph(index);
  for (const file of backendFiles) registerRouters(g, file);
  for (const file of backendFiles) scanFile(g, file);
  resolveMounts(g);
  return flattenRoutes(g);
}

/** Segments for matching: params (`:id`, `:id?`) and `*` become wildcards. */
export function routeSegments(path: string) {
  return path
    .split('/')
    .filter(Boolean)
    .map((s) => (s.startsWith(':') || s === '*' ? ':' : s.toLowerCase()));
}

/** Is `path` equal to or below `prefix`? */
export function pathUnder(path: string, prefix: string) {
  const p = joinPaths(path);
  const pre = joinPaths(prefix);
  return pre === '/' || p === pre || p.startsWith(`${pre}/`);
}
