/**
 * Ports from the code, so the probe can try them right away. (Ports from the server's own
 * listen call and from its log output are read inside the sandbox by the probe.)
 *
 *   backend   `app.listen(8000)`, `process.env.PORT || 5000`, `const PORT = 4000`, `port: 8080`
 *   frontend  vite / webpack `port:` settings, `--port 3001` / `PORT=3001` in the script,
 *             then the tool's default (CRA 3000, Vite 5173, webpack-dev-server 8080)
 */
import type { ProjectManifest } from '@codelens/shared';
import { posix } from 'node:path';
import type { ReadFile } from './start';

/** Not HTTP: MongoDB, Redis, Postgres, MySQL, SMTP, the shim's own servers. */
const NOT_HTTP = new Set([27017, 6379, 5432, 3306, 25, 465, 587, 2525, 47999, 47100]);
const valid = (n: number) => n >= 80 && n < 65536 && !NOT_HTTP.has(n);

const BACKEND_PATTERNS = [
  /\.listen\(\s*['"]?(\d{2,5})\b/g,
  /\bPORT\b['"\]]?\s*(?:\|\||\?\?)\s*['"]?(\d{2,5})\b/g,
  /\b(?:const|let|var)\s+port\s*=\s*['"]?(\d{2,5})\b/gi,
  /\bport\s*:\s*['"]?(\d{2,5})\b/gi,
];

function collect(text: string, patterns: RegExp[], into: number[]) {
  for (const re of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const n = Number(m[1]);
      if (valid(n) && !into.includes(n)) into.push(n);
    }
  }
}

const at = (dir: string, file: string) => (dir === '.' ? file : posix.join(dir, file));
const LIKELY = /(^|\/)(server|app|index|main|config|constants?|env|settings)\.[cm]?[jt]s$/;

/** Ports the backend's code mentions: the entry file first, then likely config files. */
export async function backendCodePorts(
  manifest: ProjectManifest,
  read: ReadFile,
  files: readonly string[] = [],
  entry?: string,
): Promise<number[]> {
  const backend = manifest.backend;
  if (!backend) return [];
  const inDir = (f: string) => backend.dir === '.' || f.startsWith(backend.dir + '/');
  const frontendDir = manifest.frontend?.dir;
  const candidates = [
    entry ?? backend.entryFile,
    ...files.filter(
      (f) =>
        inDir(f) &&
        LIKELY.test(f) &&
        !f.includes('node_modules/') &&
        !(frontendDir && frontendDir !== backend.dir && f.startsWith(frontendDir + '/')),
    ),
  ].filter((f): f is string => !!f);
  const ports: number[] = [];
  for (const f of [...new Set(candidates)].slice(0, 25)) {
    const text = await read(f);
    if (text) collect(text, BACKEND_PATTERNS, ports);
  }
  return ports.slice(0, 6);
}

const DEFAULTS: Record<string, number> = { cra: 3000, vite: 5173, webpack: 8080 };

/** Ports the frontend dev server may use: from its config and script, then the tool default. */
export async function frontendCodePorts(
  dir: string,
  tool: string,
  script: string | undefined,
  read: ReadFile,
): Promise<number[]> {
  const ports: number[] = [];
  if (script)
    collect(
      script,
      [/--port[= ](\d{2,5})\b/g, /\s-p\s+(\d{2,5})\b/g, /\bPORT=(\d{2,5})\b/g],
      ports,
    );
  for (const base of ['vite.config', 'webpack.config', 'webpack.dev', 'config/webpack.dev']) {
    for (const ext of ['.js', '.ts', '.mjs', '.cjs']) {
      const text = await read(at(dir, base + ext));
      if (text) collect(text, [/\bport\s*:\s*['"]?(\d{2,5})\b/gi], ports);
    }
  }
  const fallback = DEFAULTS[tool];
  if (fallback && !ports.includes(fallback)) ports.push(fallback);
  return ports;
}
