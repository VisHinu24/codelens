/**
 * The code the viva asks about, picked from the manifest and function index: auth middleware,
 * the most involved routes, the richest models, the server entry, complex functions and pages
 * that call the API. Each target is a window of at most 70 lines the model is shown with line
 * numbers, plus facts computed from the code.
 */
import { estimateTokens } from '@codelens/ai';
import type { Route } from '@codelens/shared';
import { classifier, isFrontendLayer, type FunctionInfo } from '@codelens/understanding';
import type { VivaInput } from './input';

export const TARGET_KINDS = ['auth', 'route', 'model', 'entry', 'function', 'page'] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export type Target = {
  id: string;
  kind: TargetKind;
  file: string;
  /** Shown lines, inclusive. */
  line: number;
  endLine: number;
  /** What this is, e.g. "POST /api/orders → addOrderItems (middleware: protect)". */
  title: string;
  facts: string[];
  /**
   * Where this code sits in the app, in words a student who wrote it weeks ago will recognise,
   * e.g. "API route POST /api/orders → `addOrderItems` in server/controllers/orderController.js".
   * Shown with every question about it.
   */
  context: string;
};

const MAX_WINDOW = 70;
const MAX_LINE = 200;
const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const AUTH_CODE = /\b(jsonwebtoken|bcrypt(js)?|passport|jwt\.(sign|verify)|argon2)\b/;
const AUTH_MW = /protect|auth|verify|jwt|passport|isLogged|requireLogin|ensure|admin/i;
/** App-wide library middleware: noise in a context line. */
const LIBRARY_MW =
  /^(cors|helmet|morgan|compression|cookieParser|express\.\w+|bodyParser\.\w+|json|urlencoded|static|logger|limiter|rateLimit|mongoSanitize|xss|hpp|passport\.initialize|session)$/i;

/** "Function `name` in file", or where an unnamed function is. */
const functionContext = (name: string, f: { file: string; line: number }) =>
  name.startsWith('<')
    ? `An unnamed function at line ${f.line} of ${f.file}`
    : `Function \`${name}\` in ${f.file}`;

const MODEL_HOOK = /\.(pre|post)\(\s*['"`]|\.methods\.|\.statics\.|\.virtual\(/g;

export const numbered = (text: string, from: number, to: number) =>
  text
    .split('\n')
    .slice(from - 1, to)
    .map(
      (l, i) =>
        `${String(from + i).padStart(4)} | ${l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)} …` : l}`,
    )
    .join('\n');

/** The smallest function that contains `line` in `file`. */
function fnAt(functions: readonly FunctionInfo[], file: string, line: number) {
  let best: FunctionInfo | undefined;
  for (const f of functions)
    if (f.file === file && f.line <= line && line < f.line + Math.max(1, f.lines))
      if (!best || f.lines < best.lines) best = f;
  return best;
}

const DECL = [
  /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/,
  /(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/,
  /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*[:=]\s*(?:async\b|function\b|\()/,
];

/** A function's name; `asyncHandler(async () => ...)` and friends take the variable's name. */
export function functionName(f: FunctionInfo, text: string | undefined) {
  if (!f.name.startsWith('<')) return f.name;
  const line = text?.split('\n')[f.line - 1] ?? '';
  for (const re of DECL) {
    const m = re.exec(line);
    if (m) return m[1]!;
  }
  return f.name;
}

/** Where a model's schema starts: `<var> = new Schema(` for the var passed to `model('Name', var)`. */
function schemaLine(text: string, model: string) {
  let v: string | undefined;
  for (const m of text.matchAll(/model\(\s*['"`]([\w$]+)['"`]\s*,\s*([A-Za-z_$][\w$]*)/g))
    if (m[1] === model) v = m[2];
  const i = text.split('\n').findIndex((l) => {
    // `new mongoose.Schema(`, `mongoose.Schema(` and `new Schema(` all define one.
    const m = /([A-Za-z_$][\w$]*)\s*=\s*(?:new\s+)?(?:mongoose\.)?Schema\s*\(/.exec(l);
    return !!m && (!v || m[1] === v);
  });
  return i >= 0 ? i + 1 : null;
}

const overlaps = (a: Target, file: string, line: number, endLine: number) =>
  a.file === file &&
  Math.min(a.endLine, endLine) - Math.max(a.line, line) + 1 >
    0.5 * Math.min(a.endLine - a.line + 1, endLine - line + 1);

const resourceOf = (path: string) =>
  path
    .split('/')
    .filter((s) => s && !/^(api|v\d+)$/i.test(s) && !s.startsWith(':'))[0]
    ?.toLowerCase() ?? '';

/** Picks up to `max` targets (default 12), spread over kinds and files. */
export function pickTargets(input: VivaInput, max = 12): Target[] {
  const { manifest, functions, lineCounts } = input;
  const layerOf = classifier(manifest);
  const lineCount = (f: string) => lineCounts.get(f) ?? 0;
  const window = (file: string, start: number, len: number) => {
    const n = lineCount(file);
    const line = Math.max(1, Math.min(start, n));
    return { line, endLine: Math.max(line, Math.min(n, line + Math.min(len, MAX_WINDOW) - 1)) };
  };
  const ofFn = (f: FunctionInfo) => window(f.file, f.line, Math.max(f.lines, 5));
  const nameOf = (f: FunctionInfo) => functionName(f, input.fileText(f.file));
  const routes = manifest.routes.filter((r) => lineCount(r.handler.file) > 0);

  // --- Auth middleware: the names routes use, resolved to their function.
  const mwUse = new Map<string, Route[]>();
  for (const r of routes)
    for (const m of new Set(r.middleware))
      if (AUTH_MW.test(m)) mwUse.set(m, [...(mwUse.get(m) ?? []), r]);
  const auth: Array<Target & { score: number }> = [];
  for (const [name, used] of mwUse) {
    const fn = functions
      .filter((f) => nameOf(f) === name && !isFrontendLayer(layerOf(f.file)))
      .sort(
        (a, b) =>
          Number(AUTH_CODE.test(input.fileText(b.file) ?? '')) -
          Number(AUTH_CODE.test(input.fileText(a.file) ?? '')),
      )[0];
    if (!fn) continue;
    auth.push({
      id: '',
      kind: 'auth',
      file: fn.file,
      ...ofFn(fn),
      title: `Middleware \`${name}\` in ${fn.file}`,
      context: `Authentication middleware \`${name}\` in ${fn.file}, which runs before ${used.length} route${used.length === 1 ? '' : 's'} (e.g. ${[
        ...new Set(used.map((r) => `${r.method} ${r.path}`)),
      ]
        .slice(0, 2)
        .join(', ')})`,
      facts: [
        `Used on ${used.length} route${used.length === 1 ? '' : 's'}: ${used
          .slice(0, 6)
          .map((r) => `${r.method} ${r.path}`)
          .join(', ')}${used.length > 6 ? ', …' : ''}`,
      ],
      score: used.length,
    });
  }
  auth.sort((a, b) => b.score - a.score);

  // --- Routes, one target per handler function: write routes, protected routes, complex handlers.
  const byHandler = new Map<string, { routes: Route[]; fn?: FunctionInfo }>();
  for (const r of routes) {
    const fn = r.handler.line ? fnAt(functions, r.handler.file, r.handler.line) : undefined;
    const key = fn ? `${fn.file}:${fn.line}` : `${r.handler.file}:${r.handler.line ?? 1}`;
    const cur = byHandler.get(key) ?? { routes: [], ...(fn ? { fn } : {}) };
    cur.routes.push(r);
    byHandler.set(key, cur);
  }
  const routeTargets = [...byHandler.values()]
    .map(({ routes: rs, fn }) => {
      const r = rs[0]!;
      const mw = [...new Set(rs.flatMap((x) => x.middleware))];
      const score =
        (rs.some((x) => WRITE.has(x.method)) ? 2 : 0) +
        (mw.some((m) => AUTH_MW.test(m)) ? 2 : 0) +
        Math.min(4, (fn?.complexity ?? 1) / 2) +
        Math.min(2, (fn?.lines ?? 0) / 20);
      const w = fn ? ofFn(fn) : window(r.handler.file, r.handler.line ?? 1, 30);
      const name = fn ? nameOf(fn) : 'inline handler';
      const paths = [...new Set(rs.map((x) => `${x.method} ${x.path}`))];
      // The project's own middleware (auth, roles, validation), not app-wide library setup.
      const ownMw = mw.filter((m) => !LIBRARY_MW.test(m));
      const handler = name.startsWith('<')
        ? `an inline handler in ${r.handler.file}`
        : `\`${name}\` in ${r.handler.file}`;
      return {
        id: '',
        kind: 'route' as const,
        file: r.handler.file,
        ...w,
        title: `${rs.map((x) => `${x.method} ${x.path}`).join(', ')} → \`${name}\``,
        context: `API route ${paths.slice(0, 2).join(', ')}${paths.length > 2 ? ` (+${paths.length - 2} more)` : ''}, handled by ${handler}${ownMw.length ? `, after ${ownMw.map((m) => `\`${m}\``).join(', ')}` : ''}`,
        facts: [
          `Handler \`${name}\` in ${r.handler.file}${fn ? ` (complexity ${fn.complexity})` : ''}`,
          mw.length ? `Middleware: ${mw.join(', ')}` : 'No middleware',
          `Declared in ${r.declaredAt.file}${r.declaredAt.line ? `:${r.declaredAt.line}` : ''}`,
        ],
        score,
        resource: resourceOf(r.path),
      };
    })
    .sort((a, b) => b.score - a.score);
  // Different resources first (orders, products, users ...), then the rest.
  const seenRes = new Set<string>();
  const firsts = routeTargets.filter((t) => !seenRes.has(t.resource) && !!seenRes.add(t.resource));
  const routePicks = [...firsts, ...routeTargets.filter((t) => !firsts.includes(t))];

  // --- Models: fields, references, unique fields, validators and schema hooks.
  const models = manifest.models
    .filter((m) => lineCount(m.location.file) > 0)
    .map((m) => {
      const text = input.fileText(m.location.file) ?? '';
      const hooks = text.match(MODEL_HOOK)?.length ?? 0;
      const n = lineCount(m.location.file);
      const w =
        n <= MAX_WINDOW
          ? { line: 1, endLine: n }
          : window(
              m.location.file,
              (schemaLine(text, m.name) ?? m.location.line ?? 1) - 1,
              MAX_WINDOW,
            );
      const fieldText = m.fields
        .slice(0, 12)
        .map(
          (f) =>
            `${f.name} (${f.type}${f.required ? ', required' : ''}${f.unique ? ', unique' : ''}${f.ref ? `, ref ${f.ref}` : ''})`,
        )
        .join(', ');
      return {
        id: '',
        kind: 'model' as const,
        file: m.location.file,
        ...w,
        title: `Model \`${m.name}\` in ${m.location.file}`,
        context: `Database model \`${m.name}\` in ${m.location.file}${
          m.fields.length
            ? ` (fields ${m.fields
                .slice(0, 5)
                .map((f) => f.name)
                .join(', ')}${m.fields.length > 5 ? ', …' : ''})`
            : ''
        }`,
        facts: [
          `Fields: ${fieldText}${m.fields.length > 12 ? ', …' : ''}`,
          ...(hooks ? [`Schema hooks or methods: ${hooks}`] : []),
        ],
        score:
          m.fields.length +
          2 * m.fields.filter((f) => f.ref).length +
          2 * m.fields.filter((f) => f.unique).length +
          m.fields.reduce((s, f) => s + f.validators.length, 0) +
          3 * hooks,
      };
    })
    .sort((a, b) => b.score - a.score);

  // --- Server entry: middleware order, database connection, error handling.
  const entryFile = manifest.backend?.entryFile;
  const entry: Target[] =
    entryFile && lineCount(entryFile) >= 10
      ? [
          {
            id: '',
            kind: 'entry',
            file: entryFile,
            ...window(entryFile, 1, MAX_WINDOW),
            title: `Server entry ${entryFile}`,
            context: `The server's start-up file ${entryFile} (middleware, routes and database connection)`,
            facts: [
              `${lineCount(entryFile)} lines; mounts ${new Set(routes.map((r) => r.declaredAt.file)).size} route files`,
            ],
          },
        ]
      : [];

  // --- Pages that call the API, by number of calls.
  const callsIn = new Map<string, string[]>();
  for (const c of manifest.apiCalls)
    callsIn.set(c.location.file, [
      ...(callsIn.get(c.location.file) ?? []),
      `${c.method} ${c.path}`,
    ]);
  const pages = manifest.pages
    .filter((p) => p.componentFile && lineCount(p.componentFile) > 0)
    .map((p) => {
      const file = p.componentFile!;
      const fn =
        functions.find((f) => f.file === file && nameOf(f) === p.component) ??
        [...functions.filter((f) => f.file === file)].sort((a, b) => b.lines - a.lines)[0];
      const calls = [...new Set(callsIn.get(file) ?? [])];
      return {
        id: '',
        kind: 'page' as const,
        file,
        ...(fn ? ofFn(fn) : window(file, 1, MAX_WINDOW)),
        title: `Page ${p.path} → \`${p.component}\``,
        context: `React page ${p.path} (component \`${p.component}\` in ${file})${calls.length ? `, which calls ${calls.slice(0, 2).join(', ')}` : ''}`,
        facts: [
          calls.length
            ? `Calls: ${calls.slice(0, 5).join(', ')}${calls.length > 5 ? ', …' : ''}`
            : 'No direct API calls found in this file',
        ],
        score: calls.length * 2 + (fn?.complexity ?? 0) / 2,
      };
    })
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score);

  // --- Complex functions not covered above, backend first.
  const complex = (frontend: boolean) =>
    [...functions]
      .filter(
        (f) =>
          f.complexity >= 5 &&
          lineCount(f.file) > 0 &&
          isFrontendLayer(layerOf(f.file)) === frontend &&
          layerOf(f.file) !== 'test',
      )
      .sort((a, b) => b.complexity - a.complexity)
      .map((f) => ({
        id: '',
        kind: 'function' as const,
        file: f.file,
        ...ofFn(f),
        title: `Function \`${nameOf(f)}\` in ${f.file}`,
        context: functionContext(nameOf(f), f),
        facts: [`Complexity ${f.complexity}, ${f.lines} lines`],
      }));

  // Interleaved so a short list still covers every kind.
  const queues: Target[][] = [
    auth.slice(0, 1),
    routePicks.slice(0, 1),
    models.slice(0, 1),
    pages.slice(0, 1),
    routePicks.slice(1, 2),
    complex(false).slice(0, 3),
    entry,
    routePicks.slice(2, 3),
    models.slice(1, 2),
    auth.slice(1, 2),
    pages.slice(1, 2),
    complex(true).slice(0, 3),
    routePicks.slice(3, 6),
    models.slice(2, 3),
  ];
  const picked: Target[] = [];
  for (const q of queues)
    for (const t of q) {
      if (picked.length >= max) break;
      if (picked.some((p) => overlaps(p, t.file, t.line, t.endLine))) continue;
      // Kind-specific extras (score, resource) are dropped from the stored target.
      picked.push({
        id: `t${picked.length + 1}`,
        kind: t.kind,
        file: t.file,
        line: t.line,
        endLine: t.endLine,
        title: t.title,
        facts: t.facts,
        context: t.context,
      });
      // Only the first of the 3 complex candidates is wanted unless others were skipped.
      if (t.kind === 'function') break;
    }

  // A small project: fill up to 8 with its largest other functions, backend first.
  const fill = [...functions]
    .filter((f) => f.lines >= 8 && lineCount(f.file) > 0 && layerOf(f.file) !== 'test')
    .sort(
      (a, b) =>
        Number(isFrontendLayer(layerOf(a.file))) - Number(isFrontendLayer(layerOf(b.file))) ||
        b.lines - a.lines,
    );
  for (const f of fill) {
    if (picked.length >= Math.min(8, max)) break;
    const w = ofFn(f);
    if (picked.some((p) => overlaps(p, f.file, w.line, w.endLine))) continue;
    picked.push({
      id: `t${picked.length + 1}`,
      kind: 'function',
      file: f.file,
      ...w,
      title: `Function \`${nameOf(f)}\` in ${f.file}`,
      context: functionContext(nameOf(f), f),
      facts: [`Complexity ${f.complexity}, ${f.lines} lines`],
    });
  }
  return picked;
}

/** A target as the model sees it. */
export function targetText(t: Target, text: string) {
  return [
    `## ${t.id} · ${t.kind} · ${t.title} · ${t.file} lines ${t.line}-${t.endLine}`,
    ...t.facts,
    numbered(text, t.line, t.endLine),
  ].join('\n');
}

/** Packs targets into calls of at most 3 that fit the input budget. */
export function targetGroups(
  targets: readonly Target[],
  fileText: (file: string) => string | undefined,
  budget: number,
): Target[][] {
  const groups: Target[][] = [];
  let cur: Target[] = [];
  let used = 0;
  for (const t of targets) {
    const size = estimateTokens(targetText(t, fileText(t.file) ?? '')) + 10;
    if (size > budget) continue;
    if (cur.length >= 3 || used + size > budget) {
      groups.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(t);
    used += size;
  }
  if (cur.length) groups.push(cur);
  return groups;
}
