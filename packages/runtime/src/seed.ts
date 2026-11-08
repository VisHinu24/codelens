/**
 * Seed data (M4, P1), so later API tests find documents to read:
 *
 *   1. the project's own seed script (`npm run seed`, `data:import`, or a `seeder.js` file),
 *      run with the shim so it writes to the sandbox MongoDB
 *   2. if that is missing or inserted nothing: a few documents per Mongoose model (`seed.cjs`)
 *
 * Documents are counted per collection before and after, which is the evidence either way.
 */
import type { Sandbox } from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { posix } from 'node:path';
import { synth } from './env';
import { SANDBOX_SHIM_DIR } from './paths';
import { runToEnd } from './proc';
import type { ReadFile, StartPlan } from './start';

type Pkg = { scripts?: Record<string, string> };

export type SeedPlan = { dir: string; command: string; label: string } | null;

const at = (dir: string, file: string) => (dir === '.' ? file : posix.join(dir, file));
const cwdOf = (dir: string) => (dir === '.' ? '/work/src' : `/work/src/${dir}`);

const SEED_SCRIPT =
  /^((db|data)[:-]?)?seeds?(er|ers)?([:-](dev|data|db|import|all|run|up))?$|^(data|db)[:-]import$|^import[:-]?data$/i;
const DESTRUCTIVE = /destroy|delete|drop|clear|reset|undo|\s-d\b|--d(estroy|elete)?\b/i;
const SEED_FILES = [
  'seeder.js',
  'seed.js',
  'seeds.js',
  'seed/index.js',
  'seeds/index.js',
  'seeder/index.js',
  'scripts/seed.js',
  'utils/seed.js',
  'utils/seeder.js',
  'data/seed.js',
  'data/seeder.js',
  'seed.mjs',
  'seeder.mjs',
];

/** The project's own way to seed its database, if it has one. */
export async function seedPlan(manifest: ProjectManifest, read: ReadFile): Promise<SeedPlan> {
  const backend = manifest.backend;
  if (!backend) return null;
  const dirs = [...new Set([backend.dir, manifest.rootDir])];
  for (const dir of dirs) {
    let pkg: Pkg = {};
    try {
      pkg = JSON.parse((await read(at(dir, 'package.json'))) ?? '{}') as Pkg;
    } catch {
      continue;
    }
    for (const [name, body] of Object.entries(pkg.scripts ?? {})) {
      if (SEED_SCRIPT.test(name) && !DESTRUCTIVE.test(body) && !DESTRUCTIVE.test(name))
        return { dir, command: `npm run ${name}`, label: `npm run ${name}` };
    }
  }
  for (const f of SEED_FILES) {
    const text = await read(at(backend.dir, f));
    if (text && /mongoose|mongodb|insertMany|\.create\(|\.save\(/.test(text))
      return { dir: backend.dir, command: `node ${f}`, label: `node ${at(backend.dir, f)}` };
  }
  return null;
}

export type SeedModelRow = {
  name: string;
  collection: string;
  inserted: number;
  /** model: through Model.create (validation + hooks); raw: inserted directly; skipped: had data. */
  how: 'model' | 'raw' | 'skipped';
  error?: string;
};

export type SeedResult = {
  source: 'project' | 'generated' | 'none';
  /** The project's script, when one was run. */
  script?: { command: string; exitCode: number | null; timedOut: boolean; durationMs: number };
  /** Documents per `db.collection` after seeding. */
  counts: Record<string, number>;
  inserted: number;
  models: SeedModelRow[];
  loadErrors: Array<{ file: string; error: string }>;
  /** Seed script output (evaluator values redacted by the caller). */
  log: string;
  reason?: string;
  durationMs: number;
};

type SeedJson = {
  models?: SeedModelRow[];
  loadErrors?: Array<{ file: string; error: string }>;
  counts?: Record<string, number> | null;
  error?: string | null;
};

const sum = (c: Record<string, number>) => Object.values(c).reduce((a, b) => a + b, 0);

export async function runSeed(opts: {
  sandbox: Sandbox;
  manifest: ProjectManifest;
  plan: SeedPlan;
  start: StartPlan | null;
  /** Database the backend uses (from the shim's Mongo redirect). */
  database: string;
  clean: (text: string) => string;
  timeoutMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}): Promise<SeedResult> {
  const t0 = Date.now();
  const sb = opts.sandbox;
  const backendDir = opts.manifest.backend?.dir ?? '.';
  const url = synth.MONGO_URL.replace(/\/[^/]*$/, `/${opts.database}`);
  const result: SeedResult = {
    source: 'none',
    counts: {},
    inserted: 0,
    models: [],
    loadErrors: [],
    log: '',
    durationMs: 0,
  };

  const helper = async (mode: 'count' | 'generate', round: number) => {
    const out = `/tmp/.codelens-seed-${mode}-${round}.json`;
    const runner =
      mode === 'count' || !opts.start || opts.start.how === 'node' || opts.start.how === 'npm-start'
        ? 'node'
        : opts.start.how === 'tsx'
          ? 'npx --no tsx'
          : 'TS_NODE_TRANSPILE_ONLY=1 node -r ts-node/register';
    const models = opts.manifest.models.map((m) => ({
      name: m.name,
      file: `/work/src/${m.location.file}`,
      fields: m.fields,
    }));
    const r = await runToEnd(sb, {
      name: `seed-${mode}-${round}`,
      cwd: cwdOf(backendDir),
      command: `${runner} ${SANDBOX_SHIM_DIR}/seed.cjs`,
      mode: mode === 'count' ? 'none' : 'boot',
      env: {
        CODELENS_SEED_MODE: mode,
        CODELENS_SEED_URL: url,
        CODELENS_SEED_OUT: out,
        ...(mode === 'generate' ? { CODELENS_SEED_MODELS: JSON.stringify(models) } : {}),
      },
      timeoutMs: mode === 'count' ? 60_000 : 120_000,
      maxLog: 20_000,
    });
    let json: SeedJson = {};
    try {
      json = JSON.parse((await sb.readFile(out, 2_000_000)).trim() || '{}') as SeedJson;
    } catch {
      // keep empty
    }
    if (!json.error && r.code !== 0)
      json.error = r.timedOut
        ? 'timed out'
        : opts.clean(r.log).trim().split('\n').at(-1) || 'failed';
    return json;
  };

  const before = await helper('count', 0);
  if (before.error) {
    result.reason = `Could not read the database: ${before.error}`;
    result.durationMs = Date.now() - t0;
    return result;
  }
  const baseline = before.counts ?? {};
  const diff = (after: Record<string, number>) => {
    let n = 0;
    for (const [k, v] of Object.entries(after)) n += Math.max(0, v - (baseline[k] ?? 0));
    return n;
  };

  if (opts.plan) {
    const r = await runToEnd(sb, {
      name: 'seed-project',
      cwd: cwdOf(opts.plan.dir),
      command: opts.plan.command,
      mode: 'boot',
      timeoutMs: opts.timeoutMs ?? 90_000,
    });
    result.script = {
      command: opts.plan.label,
      exitCode: r.code,
      timedOut: r.timedOut,
      durationMs: r.durationMs,
    };
    result.log = opts.clean(r.log);
    opts.log?.('seed script finished', { command: opts.plan.label, code: r.code });
    const after = await helper('count', 1);
    result.counts = after.counts ?? {};
    result.inserted = diff(result.counts);
    if (result.inserted > 0) {
      result.source = 'project';
      result.durationMs = Date.now() - t0;
      return result;
    }
  }

  if (!opts.manifest.models.length) {
    result.reason = opts.plan
      ? 'The seed script inserted nothing, and no Mongoose models were found to generate documents from.'
      : 'No seed script and no Mongoose models were found.';
    result.counts = sum(result.counts) ? result.counts : baseline;
    result.durationMs = Date.now() - t0;
    return result;
  }
  const gen = await helper('generate', 0);
  result.models = gen.models ?? [];
  result.loadErrors = (gen.loadErrors ?? []).map((e) => ({
    file: e.file.replace(/^\/work\/src\//, ''),
    error: opts.clean(e.error),
  }));
  const after = await helper('count', 2);
  result.counts = after.counts ?? {};
  result.inserted = diff(result.counts);
  if (result.inserted > 0) result.source = 'generated';
  else
    result.reason = gen.error
      ? `Generating documents failed: ${opts.clean(gen.error)}`
      : 'No documents could be generated.';
  result.durationMs = Date.now() - t0;
  return result;
}
