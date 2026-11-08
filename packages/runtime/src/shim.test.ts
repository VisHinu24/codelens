/**
 * The shim on plain Node (no sandbox): env defaults, exit guard, HTTP mocks, listen log, harness.
 * MongoDB and nodemailer redirection need those packages and run in the sandbox tests.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SHIM_DIR } from './paths';

const FIX = join(import.meta.dirname, '__fixtures__', 'shim');
const SHIM = join(SHIM_DIR, 'shim.cjs');
const tmp = mkdtempSync(join(tmpdir(), 'codelens-shim-'));
const children: ChildProcess[] = [];
afterAll(() => children.forEach((c) => c.kill()));

let n = 0;
function run(
  script: string,
  opts: { mode?: string; env?: Record<string, string>; args?: string[]; wait?: boolean } = {},
) {
  const log = join(tmp, `shim-${++n}.log`);
  const child = spawn(process.execPath, ['--require', SHIM, script, ...(opts.args ?? [])], {
    cwd: FIX,
    env: {
      PATH: process.env.PATH ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? '',
      CODELENS_SHIM_MODE: opts.mode ?? 'boot',
      CODELENS_SHIM_LOG: log,
      CODELENS_SHIM_SEED: 'test-seed',
      ...opts.env,
    },
  });
  children.push(child);
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  const events = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return { child, exited, out: () => out, events };
}

const waitFor = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out');
};

const httpJson = (port: number, path: string) =>
  new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    get({ host: '127.0.0.1', port, path }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(b) }));
    }).on('error', reject);
  });

describe('shim', () => {
  it('fills keys the project reads, not ones dependencies or the machine read', async () => {
    const lib = join(FIX, 'node_modules', 'fake-lib');
    mkdirSync(lib, { recursive: true });
    writeFileSync(
      join(lib, 'index.js'),
      'exports.read = () => process.env.LIB_ONLY_KEY ?? null;\n',
    );
    const r = run('env-read.cjs', { env: { ALREADY_SET: 'kept' } });
    expect(await r.exited).toBe(0);
    const out = JSON.parse(r.out().trim().split('\n').at(-1)!);
    expect(out.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(out.port).toBe('5000');
    expect(out.color).toBeNull();
    expect(out.libOnly).toBeNull();
    expect(out.set).toBe('kept');
    const env = r.events().filter((e) => e.ev === 'env');
    expect(env.map((e) => e.key).sort()).toEqual(['JWT_SECRET', 'PORT']);
  });

  it('writes to process.env still work (CRA/webpack overwrite NODE_ENV)', async () => {
    const r = run('env-write.cjs', { env: { NODE_ENV: 'test' } });
    expect(await r.exited).toBe(0);
    expect(JSON.parse(r.out().trim())).toEqual({
      nodeEnv: 'development',
      defined: 'd',
      deleted: false,
    });
  });

  it('boot mode lets process.exit through; guarded mode blocks it during startup', async () => {
    expect(await run('exit.cjs').exited).toBe(3);
    const g = run('exit.cjs', { mode: 'guarded' });
    await waitFor(() => g.out().includes('alive'));
    g.child.kill();
    expect(g.events().some((e) => e.ev === 'exit_blocked' && e.code === 3)).toBe(true);
  });

  it('guarded mode sends third-party HTTP and fetch to the mock server', async () => {
    const port = 47000 + Math.floor(Math.random() * 900);
    const mocks = join(tmp, 'mocks.log');
    const server = spawn(process.execPath, [join(SHIM_DIR, 'mock-server.cjs')], {
      env: { CODELENS_MOCK_PORT: String(port), CODELENS_MOCK_LOG: mocks },
    });
    children.push(server);
    await new Promise((r) => setTimeout(r, 500));
    const r = run('http.cjs', { mode: 'guarded', env: { CODELENS_MOCK_PORT: String(port) } });
    await waitFor(() => r.out().includes('stripe'));
    expect(JSON.parse(r.out().trim())).toEqual({
      stripe: 'charge',
      ai: 'This is a mocked AI response from CodeLens.',
    });
    const calls = readFileSync(mocks, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(calls.map((c) => c.service)).toEqual(['stripe', 'openai']);
  });

  it('logs every port a server listens on', async () => {
    const r = run('listen.cjs');
    await r.exited;
    expect(r.events().find((e) => e.ev === 'listen')?.port).toEqual(expect.any(Number));
  });

  it('harness serves a captured app whose startup crashed', async () => {
    const port = 46000 + Math.floor(Math.random() * 900);
    const result = join(tmp, 'harness-app.json');
    const r = run(join(SHIM_DIR, 'harness.cjs'), {
      mode: 'harness',
      env: {
        CODELENS_HARNESS_ENTRY: join(FIX, 'app-crash.cjs'),
        CODELENS_HARNESS_PORT: String(port),
        CODELENS_HARNESS_RESULT: result,
      },
    });
    await waitFor(() => existsSync(result), 15_000);
    const res = JSON.parse(readFileSync(result, 'utf8'));
    expect(res).toMatchObject({ mode: 'app', routes: 1, port });
    expect(res.entryError).toContain('startup failed');
    expect(await httpJson(port, '/api/ping')).toEqual({ status: 200, body: { pong: true } });
    r.child.kill();
  }, 20_000);

  it('harness mounts router files when no app could be created', async () => {
    const port = 45000 + Math.floor(Math.random() * 900);
    const result = join(tmp, 'harness-routers.json');
    const r = run(join(SHIM_DIR, 'harness.cjs'), {
      mode: 'harness',
      env: {
        CODELENS_HARNESS_ENTRY: join(FIX, 'no-app.cjs'),
        CODELENS_HARNESS_ROUTERS: JSON.stringify([
          { file: join(FIX, 'routes', 'items.cjs'), prefix: '/api/items' },
        ]),
        CODELENS_HARNESS_PORT: String(port),
        CODELENS_HARNESS_RESULT: result,
      },
    });
    await waitFor(() => existsSync(result), 15_000);
    expect(JSON.parse(readFileSync(result, 'utf8'))).toMatchObject({ mode: 'routers', routes: 1 });
    expect(await httpJson(port, '/api/items/42')).toEqual({ status: 200, body: { id: '42' } });
    r.child.kill();
  }, 20_000);
});

describe('shim: package managers and node-config', () => {
  it("leaves npm's own process alone (wrapping its env breaks npm)", async () => {
    const r = run(join('bin', 'npm-cli.js'));
    expect(await r.exited).toBe(0);
    expect(JSON.parse(r.out())).toEqual({ secret: null });
    expect(r.events()).toEqual([]);
  });

  it('config.get() of a property no config file defines gets a typed stand-in', async () => {
    const dir = join(FIX, 'node_modules', 'config');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'index.js'),
      `function Config() {}
Config.prototype.get = function (p) { throw new Error('Configuration property "' + p + '" is not defined'); };
module.exports = new Config();
`,
    );
    const r = run('config-get.cjs');
    expect(await r.exited).toBe(0);
    expect(JSON.parse(r.out())).toEqual({ uri: 'mongodb://mongo:27017/codelens', port: 5000 });
    expect(r.events().filter((e) => e.ev === 'env')).toEqual([
      expect.objectContaining({ key: 'config:mongoURI', type: 'mongo_uri' }),
      expect.objectContaining({ key: 'config:server.port', type: 'port', value: '5000' }),
    ]);
  });
});
