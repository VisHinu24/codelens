import { posix } from 'node:path';
import type { ProjectTree } from '../tree';
import { joinPath, type Pkg } from './packages';

const CODE_FILE = /\.(c|m)?[jt]sx?$/;
const SCRIPT_KEYS = ['start', 'dev', 'server', 'serve', 'start:dev', 'start:server', 'backend'];
const RUNNERS = new Set(['npm', 'yarn', 'pnpm']);
const CANDIDATE_NAMES = ['server', 'index', 'app', 'main'];
const CANDIDATE_DIRS = ['', 'src/', 'server/', 'backend/', 'api/'];
const CANDIDATE_EXTS = ['.js', '.ts', '.mjs', '.cjs'];

/** Splits a shell command into words, keeping quoted strings together (quotes removed). */
function words(cmd: string) {
  return (cmd.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => ({
    text: w.replace(/^["']|["']$/g, ''),
    quoted: /^["']/.test(w),
  }));
}

/** `dist/server.js` usually comes from `src/server.ts`; try the source when the build is missing. */
function sourceFor(tree: ProjectTree, built: string): string | null {
  const m = built.match(/^(.*?)(?:^|\/)(?:dist|build|out)\/(.+)\.(c|m)?js$/);
  if (!m) return null;
  const base = m[1] ? `${m[1]}/` : '';
  for (const ext of ['.ts', '.js']) {
    const candidate = posix.normalize(`${base}src/${m[2]}${ext}`);
    if (tree.has(candidate)) return candidate;
  }
  return null;
}

function fromScript(tree: ProjectTree, pkg: Pkg, script: string, depth: number): string | null {
  const cmd = pkg.json.scripts?.[script];
  if (!cmd || depth > 3) return null;

  for (const segment of cmd.split(/&&|\|\||;/)) {
    let cwd = pkg.dir;
    const ws = words(segment.trim());
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i]!;
      if (w.text === 'cd' && ws[i + 1]) {
        cwd = joinPath(cwd, ws[i + 1]!.text);
        i++;
        continue;
      }
      // concurrently "npm run server" "npm run client": look inside quoted commands
      if (w.quoted && w.text.includes(' ')) {
        const nested = fromScript(
          tree,
          { ...pkg, json: { ...pkg.json, scripts: { __inline: w.text } } },
          '__inline',
          depth + 1,
        );
        if (nested) return nested;
        continue;
      }
      // npm run server / yarn server / pnpm run dev
      if (RUNNERS.has(w.text) && cwd === pkg.dir) {
        const next = ws[i + 1]?.text === 'run' ? ws[i + 2]?.text : ws[i + 1]?.text;
        if (next && next !== script && pkg.json.scripts?.[next]) {
          const nested = fromScript(tree, pkg, next, depth + 1);
          if (nested) return nested;
        }
        continue;
      }
      if (!w.text.startsWith('-') && CODE_FILE.test(w.text)) {
        const candidate = joinPath(cwd, w.text);
        if (tree.has(candidate)) return candidate;
        const src = sourceFor(tree, candidate);
        if (src) return src;
      }
    }
  }
  return null;
}

/** Finds the file that starts the Express server, relative to the repo root. */
export async function resolveBackendEntry(tree: ProjectTree, pkg: Pkg): Promise<string | null> {
  for (const key of SCRIPT_KEYS) {
    const entry = fromScript(tree, pkg, key, 0);
    if (entry) return entry;
  }

  if (pkg.json.main) {
    const main = joinPath(pkg.dir, pkg.json.main);
    for (const candidate of [main, `${main}.js`, `${main}/index.js`]) {
      if (tree.has(candidate)) return candidate;
    }
  }

  // Fall back to conventional names; prefer one that actually calls listen().
  const candidates: string[] = [];
  for (const dir of CANDIDATE_DIRS)
    for (const name of CANDIDATE_NAMES)
      for (const ext of CANDIDATE_EXTS) {
        const path = joinPath(pkg.dir, `${dir}${name}${ext}`);
        if (tree.has(path)) candidates.push(path);
      }
  for (const path of candidates) {
    if (/\.listen\s*\(/.test((await tree.read(path)) ?? '')) return path;
  }
  return candidates[0] ?? null;
}

export function detectMongo(pkg: Pkg): 'mongoose' | 'native' | 'none' {
  if (pkg.deps.has('mongoose')) return 'mongoose';
  if (pkg.deps.has('mongodb')) return 'native';
  return 'none';
}

export function detectLanguage(tree: ProjectTree, pkg: Pkg, entry?: string | null): 'js' | 'ts' {
  if (entry && /\.(c|m)?tsx?$/.test(entry)) return 'ts';
  if (entry) return 'js';
  return pkg.deps.has('typescript') && tree.has(joinPath(pkg.dir, 'tsconfig.json')) ? 'ts' : 'js';
}
