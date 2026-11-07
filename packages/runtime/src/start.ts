/**
 * How to start the backend, which MongoDB version it needs, and (for the harness) where each
 * router file is mounted. All from the manifest and the project's files; nothing is run here.
 */
import type { ProjectManifest } from '@codelens/shared';
import { posix } from 'node:path';

export type ReadFile = (file: string) => Promise<string | null>;
type Pkg = {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

export type StartPlan = {
  /** Folder to start in, relative to the project root (`.` for the root). */
  dir: string;
  /** Entry file relative to the project root. */
  entry: string;
  /** Shell command, run in `dir`. */
  command: string;
  how: 'node' | 'tsx' | 'ts-node' | 'npm-start';
};

const at = (dir: string, file: string) => (dir === '.' ? file : posix.join(dir, file));
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

async function readPkg(read: ReadFile, dir: string): Promise<Pkg | null> {
  try {
    return JSON.parse((await read(at(dir, 'package.json'))) ?? 'null') as Pkg | null;
  } catch {
    return null;
  }
}

/** `node server.js`, `nodemon src/index.js`, `ts-node src/app.ts` → the file. */
export function entryFromScript(script: string | undefined): string | null {
  if (!script) return null;
  const m = script.match(
    /(?:^|&&|;)\s*(?:cross-env\s+(?:\w+=\S+\s+)*)?(?:node|nodemon|ts-node|ts-node-dev|tsx(?:\s+watch)?)\s+(?:--?[\w-]+(?:=\S+)?\s+)*([\w./-]+\.(?:[cm]?js|[cm]?ts))/,
  );
  return m ? m[1]!.replace(/^\.\//, '') : null;
}

export async function startPlan(
  manifest: ProjectManifest,
  read: ReadFile,
): Promise<StartPlan | { error: string }> {
  const backend = manifest.backend;
  if (!backend) return { error: 'No backend was found in the project.' };
  const pkg = (await readPkg(read, backend.dir)) ?? {};
  const scripts = pkg.scripts ?? {};
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  const fromScript = entryFromScript(scripts.start) ?? entryFromScript(scripts.dev);
  const entry = backend.entryFile ?? (fromScript ? at(backend.dir, fromScript) : null);
  if (!entry) return { error: 'No backend entry file could be found.' };

  const rel = backend.dir === '.' ? entry : posix.relative(backend.dir, entry);
  if (!/\.[cm]?ts$/.test(entry))
    return { dir: backend.dir, entry, command: `node ${q(rel)}`, how: 'node' };
  if (deps.tsx) return { dir: backend.dir, entry, command: `npx --no tsx ${q(rel)}`, how: 'tsx' };
  if (deps['ts-node'])
    return {
      dir: backend.dir,
      entry,
      command: `TS_NODE_TRANSPILE_ONLY=1 node -r ts-node/register ${q(rel)}`,
      how: 'ts-node',
    };
  if (scripts.start)
    return {
      dir: backend.dir,
      entry,
      command: scripts.build ? 'npm run build && npm start' : 'npm start',
      how: 'npm-start',
    };
  return { dir: backend.dir, entry, command: `npx --no tsx ${q(rel)}`, how: 'tsx' };
}

/** MongoDB 6+ dropped the wire protocol that mongoose ≤ 5 / driver ≤ 3 use, so they get 5.0. */
export async function mongoVersionFor(
  manifest: ProjectManifest,
  read: ReadFile,
): Promise<'5.0' | '7.0'> {
  const dir = manifest.backend?.dir ?? manifest.rootDir;
  const pkg = (await readPkg(read, dir)) ?? {};
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  const major = (range: string | undefined) => {
    const m = range?.match(/(\d+)/);
    return m ? Number(m[1]) : null;
  };
  const mongoose = major(deps.mongoose);
  const driver = major(deps.mongodb);
  if ((mongoose !== null && mongoose <= 5) || (driver !== null && driver <= 3)) return '5.0';
  return '7.0';
}

const ROUTE_CALL = /\.(get|post|put|patch|delete|all|options|head)\(\s*(['"`])([^'"`]*)\2/i;

/**
 * Router files and the prefix each is mounted at, for harness mode. The prefix is the route's
 * full path minus the path written in the router file (`router.get('/:id')` + `/api/items/:id`).
 */
export async function harnessRouters(
  manifest: ProjectManifest,
  read: ReadFile,
  entry?: string,
): Promise<Array<{ file: string; prefix: string }>> {
  const byFile = new Map<string, ProjectManifest['routes']>();
  for (const r of manifest.routes) {
    const f = r.declaredAt.file;
    if (f === entry) continue;
    byFile.set(f, [...(byFile.get(f) ?? []), r]);
  }
  const out: Array<{ file: string; prefix: string }> = [];
  for (const [file, routes] of byFile) {
    const lines = ((await read(file)) ?? '').split(/\r?\n/);
    // Routes on `app.` mean this file is an app, not a router.
    if (
      routes.some((r) =>
        /\bapp\.(get|post|put|patch|delete|use|all)\(/.test(
          lines[(r.declaredAt.line ?? 1) - 1] ?? '',
        ),
      )
    )
      continue;
    const prefixes = new Map<string, number>();
    for (const r of routes) {
      const local = (lines[(r.declaredAt.line ?? 1) - 1] ?? '').match(ROUTE_CALL)?.[3];
      if (local === undefined) continue;
      const norm = (p: string) => p.replace(/\/+$/, '') || '/';
      const full = norm(r.path);
      const tail = norm(local);
      let prefix: string | null = null;
      if (tail === '/') prefix = full;
      else if (full.endsWith(tail)) prefix = full.slice(0, full.length - tail.length) || '/';
      if (prefix !== null) prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1);
    }
    const best = [...prefixes.entries()].sort((a, b) => b[1] - a[1])[0];
    out.push({ file, prefix: best ? best[0] : '/' });
  }
  return out;
}
