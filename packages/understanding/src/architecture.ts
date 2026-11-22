/**
 * Architecture facts, worked out from the manifest and the import graph (no AI): which layer
 * each source file belongs to, how the layers import each other, the most-used modules, and the
 * data flow from frontend API calls to routes, handlers and models.
 */
import type { ProjectManifest } from '@codelens/shared';
import type { UnderstandingInput } from './input';

export const FRONTEND_LAYERS = [
  'page',
  'component',
  'state',
  'api_client',
  'frontend_other',
] as const;
export const BACKEND_LAYERS = [
  'entry',
  'route',
  'controller',
  'middleware',
  'service',
  'model',
  'config',
  'util',
  'backend_other',
] as const;
export type Layer = (typeof FRONTEND_LAYERS)[number] | (typeof BACKEND_LAYERS)[number] | 'test';

export const LAYER_LABEL: Record<Layer, string> = {
  page: 'Pages',
  component: 'Components',
  state: 'State (store, context, hooks)',
  api_client: 'API client',
  frontend_other: 'Other frontend',
  entry: 'Server entry',
  route: 'Routes',
  controller: 'Controllers',
  middleware: 'Middleware',
  service: 'Services',
  model: 'Models',
  config: 'Config / DB',
  util: 'Utilities',
  backend_other: 'Other backend',
  test: 'Tests',
};

export const isFrontendLayer = (l: Layer) => (FRONTEND_LAYERS as readonly string[]).includes(l);

const SOURCE = /\.(c|m)?(j|t)sx?$/;
const folderHas = (file: string, names: RegExp) =>
  file
    .split('/')
    .slice(0, -1)
    .some((seg) => names.test(seg));

const inDir = (file: string, dir: string | undefined) =>
  dir !== undefined && (dir === '.' || file === dir || file.startsWith(`${dir}/`));

/** The sets of files the manifest already knows the role of. */
function knownFiles(m: ProjectManifest) {
  const routes = new Set(m.routes.map((r) => r.declaredAt.file));
  const handlers = new Set(m.routes.map((r) => r.handler.file).filter((f) => !routes.has(f)));
  return {
    routes,
    handlers,
    models: new Set(m.models.map((x) => x.location.file)),
    pages: new Set(m.pages.map((p) => p.componentFile).filter((f): f is string => !!f)),
    apiCalls: new Set(m.apiCalls.map((c) => c.location.file)),
    components: new Set(m.components.map((c) => c.location.file)),
  };
}

const depth = (dir: string) => (dir === '.' ? 0 : dir.split('/').length);

export function classifier(m: ProjectManifest) {
  const known = knownFiles(m);
  const split =
    m.frontend && m.backend && m.frontend.dir !== m.backend.dir
      ? { fe: m.frontend.dir, be: m.backend.dir }
      : null;

  const isFrontend = (file: string) => {
    if (!m.frontend) return false;
    if (!m.backend) return true;
    if (split) {
      const fe = inDir(file, split.fe);
      const be = inDir(file, split.be);
      // Nested folders (e.g. backend at the root, frontend in `frontend/`): the deeper one wins.
      if (fe && be) return depth(split.fe) > depth(split.be);
      if (fe) return true;
      if (be && split.be !== '.') return false;
    }
    if (known.routes.has(file) || known.models.has(file) || known.handlers.has(file)) return false;
    if (known.pages.has(file) || known.apiCalls.has(file) || known.components.has(file))
      return true;
    if (folderHas(file, /^(server|backend)$/i)) return false;
    return /\.(j|t)sx$/.test(file) || folderHas(file, /^(client|frontend|web)$/i);
  };

  return (file: string): Layer => {
    if (
      /(^|\/)(__tests__|tests?|spec|cypress|e2e)\//.test(file) ||
      /\.(test|spec)\.[^.]+$/.test(file)
    )
      return 'test';
    if (isFrontend(file)) {
      if (known.pages.has(file) || folderHas(file, /^(pages|screens|views|routes)$/i))
        return 'page';
      if (
        folderHas(
          file,
          /^(redux|store|actions|reducers|slices|features|context|contexts|hooks|state)$/i,
        )
      )
        return 'state';
      if (known.apiCalls.has(file) || folderHas(file, /^(services|api|apis|http)$/i))
        return 'api_client';
      if (known.components.has(file) || folderHas(file, /^(components|layouts?|ui)$/i))
        return 'component';
      return 'frontend_other';
    }
    if (m.backend?.entryFile === file) return 'entry';
    if (known.models.has(file) || folderHas(file, /^(models?|schemas?|entities)$/i)) return 'model';
    if (known.routes.has(file) || folderHas(file, /^(routes?|routers?)$/i)) return 'route';
    if (known.handlers.has(file) || folderHas(file, /^(controllers?|handlers?)$/i))
      return 'controller';
    if (folderHas(file, /^(middlewares?|guards?)$/i)) return 'middleware';
    if (folderHas(file, /^(services?)$/i)) return 'service';
    if (folderHas(file, /^(config|configs|db|database)$/i)) return 'config';
    if (folderHas(file, /^(utils?|helpers?|lib|libs)$/i)) return 'util';
    return 'backend_other';
  };
}

export type LayerGroup = {
  layer: Layer;
  label: string;
  side: 'frontend' | 'backend' | 'test';
  files: string[];
};
export type LayerEdge = { from: Layer; to: Layer; imports: number };
export type KeyModule = { file: string; layer: Layer; importedBy: number; imports: number };

export type ArchitectureFacts = {
  layout: ProjectManifest['layout'];
  frontend: { dir: string; tool: string } | null;
  backend: { dir: string; entryFile: string | null; mongo: string } | null;
  sourceFiles: number;
  layers: LayerGroup[];
  layerEdges: LayerEdge[];
  keyModules: KeyModule[];
  dataFlow: {
    apiCalls: number;
    apiCallsMatched: number;
    routes: number;
    protectedRoutes: number;
    routesWithModel: number;
    models: number;
    pages: number;
  };
  /** Plain observations a reviewer would make, each true by construction. */
  observations: string[];
  /** File → layer, for every source file. */
  fileLayer: Record<string, Layer>;
};

const AUTH_MW = /protect|auth|verify|jwt|passport|isLogged|requireLogin|ensure/i;

export function buildArchitecture(input: UnderstandingInput): ArchitectureFacts {
  const m = input.manifest;
  const layerOf = classifier(m);
  const files = new Set<string>();
  // Files that import something, files only imported, files with functions, and every file
  // the manifest places (routes, models, pages, API calls).
  for (const [f, deps] of Object.entries(input.importGraph)) {
    files.add(f);
    for (const d of deps) files.add(d);
  }
  for (const f of input.functions) files.add(f.file);
  for (const r of m.routes) files.add(r.declaredAt.file).add(r.handler.file);
  for (const x of m.models) files.add(x.location.file);
  for (const p of m.pages) if (p.componentFile) files.add(p.componentFile);
  for (const c of m.apiCalls) files.add(c.location.file);
  const sources = [...files].filter((f) => SOURCE.test(f) && input.lineCounts.has(f)).sort();

  const fileLayer: Record<string, Layer> = {};
  const groups = new Map<Layer, string[]>();
  for (const f of sources) {
    const l = layerOf(f);
    fileLayer[f] = l;
    groups.set(l, [...(groups.get(l) ?? []), f]);
  }
  const order: Layer[] = [...FRONTEND_LAYERS, ...BACKEND_LAYERS, 'test'];
  const layers: LayerGroup[] = order
    .filter((l) => groups.has(l))
    .map((l) => ({
      layer: l,
      label: LAYER_LABEL[l],
      side: l === 'test' ? 'test' : isFrontendLayer(l) ? 'frontend' : 'backend',
      files: groups.get(l)!,
    }));

  const edgeCount = new Map<string, number>();
  const importedBy = new Map<string, number>();
  for (const [from, deps] of Object.entries(input.importGraph)) {
    const lf = fileLayer[from];
    if (!lf) continue;
    for (const to of deps) {
      const lt = fileLayer[to];
      if (!lt) continue;
      importedBy.set(to, (importedBy.get(to) ?? 0) + 1);
      if (lf !== lt && lf !== 'test' && lt !== 'test') {
        const k = `${lf}\u0000${lt}`;
        edgeCount.set(k, (edgeCount.get(k) ?? 0) + 1);
      }
    }
  }
  const layerEdges = [...edgeCount.entries()]
    .map(([k, n]) => {
      const [from, to] = k.split('\u0000') as [Layer, Layer];
      return { from, to, imports: n };
    })
    .sort(
      (a, b) => b.imports - a.imports || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
    );

  const keyModules = sources
    .filter((f) => fileLayer[f] !== 'test' && (importedBy.get(f) ?? 0) >= 2)
    .map((f) => ({
      file: f,
      layer: fileLayer[f]!,
      importedBy: importedBy.get(f) ?? 0,
      imports: input.importGraph[f]?.length ?? 0,
    }))
    .sort((a, b) => b.importedBy - a.importedBy || a.file.localeCompare(b.file))
    .slice(0, 10);

  const routesWithModel = m.routes.filter((r) => input.routeModels?.[r.id]).length;
  const protectedRoutes = m.routes.filter((r) =>
    r.middleware.some((mw) => AUTH_MW.test(mw)),
  ).length;
  const has = (l: Layer) => groups.has(l);
  const observations: string[] = [];
  if (m.routes.length && !has('controller'))
    observations.push(
      'Route handlers are written inside the route files; there is no separate controller layer.',
    );
  if (has('controller'))
    observations.push('Routes delegate to handler functions in a separate controller layer.');
  if (has('service'))
    observations.push('Business logic has a service layer between handlers and models.');
  if (m.routes.length && protectedRoutes === 0)
    observations.push('No route is guarded by an authentication middleware.');
  if (m.routes.length && protectedRoutes > 0)
    observations.push(
      `${protectedRoutes} of ${m.routes.length} routes are guarded by an authentication middleware.`,
    );
  if (m.apiCalls.length)
    observations.push(
      `${m.apiCalls.filter((c) => c.routeId).length} of ${m.apiCalls.length} frontend API calls match a backend route.`,
    );
  const unmounted = m.routes.filter((r) => !r.mounted).length;
  if (unmounted) observations.push(`${unmounted} routes belong to a router that is never mounted.`);
  if (!has('test')) observations.push('There are no test files.');

  return {
    layout: m.layout,
    frontend: m.frontend ? { dir: m.frontend.dir, tool: m.frontend.tool } : null,
    backend: m.backend
      ? { dir: m.backend.dir, entryFile: m.backend.entryFile, mongo: m.backend.mongo }
      : null,
    sourceFiles: sources.length,
    layers,
    layerEdges,
    keyModules,
    dataFlow: {
      apiCalls: m.apiCalls.length,
      apiCallsMatched: m.apiCalls.filter((c) => c.routeId).length,
      routes: m.routes.length,
      protectedRoutes,
      routesWithModel,
      models: m.models.length,
      pages: m.pages.length,
    },
    observations,
    fileLayer,
  };
}

/** The facts as compact text for the model, with file paths it can cite. */
export function architectureText(a: ArchitectureFacts): string {
  const lines = [
    '# Architecture facts (computed from the code)',
    `layout: ${a.layout}`,
    a.backend
      ? `backend: ${a.backend.dir}, entry ${a.backend.entryFile ?? 'unknown'}, database ${a.backend.mongo}`
      : 'backend: none found',
    a.frontend ? `frontend: ${a.frontend.dir} (${a.frontend.tool})` : 'frontend: none found',
    `data flow: ${a.dataFlow.pages} pages, ${a.dataFlow.apiCalls} frontend API calls (${a.dataFlow.apiCallsMatched} match a route), ${a.dataFlow.routes} routes (${a.dataFlow.protectedRoutes} need auth, ${a.dataFlow.routesWithModel} use a model), ${a.dataFlow.models} models`,
    '## Layers',
    ...a.layers.map(
      (l) =>
        `${l.label} (${l.files.length}): ${l.files.slice(0, 8).join(', ')}${l.files.length > 8 ? ', …' : ''}`,
    ),
    '## Imports between layers',
    ...a.layerEdges
      .slice(0, 15)
      .map((e) => `${LAYER_LABEL[e.from]} → ${LAYER_LABEL[e.to]}: ${e.imports}`),
    '## Most-imported modules',
    ...a.keyModules.map(
      (k) => `${k.file} (${LAYER_LABEL[k.layer]}), imported by ${k.importedBy} files`,
    ),
    '## Observations',
    ...a.observations.map((o) => `- ${o}`),
  ];
  return lines.join('\n');
}
