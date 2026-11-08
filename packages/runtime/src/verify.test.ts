import { analyzeProject, detectProject, memoryTree } from '@codelens/analyzers';
import { describe, expect, it } from 'vitest';
import type { BootResult } from './boot';
import { categorize, classify, extractCrash } from './classify';
import { frontendEnv, frontendPlan } from './frontend';
import { backendCodePorts, frontendCodePorts } from './ports';
import { runFindings } from './run-findings';
import { seedPlan } from './seed';
import type { RunResult } from './verify';

async function manifestOf(files: Record<string, string>) {
  const tree = memoryTree(files);
  const detected = await detectProject(tree, { source: { type: 'zip' } });
  const { manifest } = await analyzeProject(tree, detected, {
    projectDir: '.',
    eslint: false,
    audit: false,
  });
  return { manifest, read: (f: string) => tree.read(f), files: tree.files };
}

const pkg = (o: object) => JSON.stringify(o);
const split = (client: object, server: object = {}, extra: Record<string, string> = {}) =>
  manifestOf({
    'server/package.json': pkg({
      name: 'server',
      main: 'index.js',
      scripts: { start: 'node index.js' },
      dependencies: { express: '^4.18.0', mongoose: '^7.0.0' },
      ...server,
    }),
    'server/index.js': `const express = require('express');\nconst app = express();\nconst PORT = process.env.PORT || 8000;\napp.get('/api/ping', (req, res) => res.json({ ok: true }));\napp.listen(PORT);\n`,
    'client/package.json': pkg({ name: 'client', ...client }),
    'client/src/App.jsx': 'export default function App() { return null; }',
    ...extra,
  });

describe('ports from code', () => {
  it('finds the backend fallback port and skips non-HTTP ports', async () => {
    const { manifest, read, files } = await split({
      dependencies: { react: '^18.0.0', 'react-scripts': '5.0.1' },
    });
    expect(await backendCodePorts(manifest, read, files)).toEqual([8000]);
    expect(
      await backendCodePorts(manifest, async () => 'app.listen(27017); app.listen(4000)'),
    ).toEqual([4000]);
  });

  it('finds the frontend port in the vite config and the script, then the default', async () => {
    const read = async (f: string) =>
      f === 'web/vite.config.ts' ? 'export default { server: { port: 3005, proxy: {} } }' : null;
    expect(await frontendCodePorts('web', 'vite', 'vite --port 4100', read)).toEqual([
      4100, 3005, 5173,
    ]);
    expect(await frontendCodePorts('web', 'cra', 'react-scripts start', async () => null)).toEqual([
      3000,
    ]);
  });
});

describe('frontend plan', () => {
  it('CRA: npm start; webpack 4 era on Node 18 gets the legacy OpenSSL flag', async () => {
    const { manifest, read } = await split({
      scripts: { start: 'react-scripts start', build: 'react-scripts build' },
      dependencies: { react: '^17.0.0', 'react-scripts': '4.0.3' },
    });
    const plan = await frontendPlan(manifest, read, '18');
    expect(plan).toMatchObject({
      dir: 'client',
      tool: 'cra',
      sameAsBackend: false,
      dev: { script: 'start', command: 'npm run start' },
      build: { script: 'build', command: 'npm run build' },
      legacyOpenssl: true,
    });
    expect((await frontendPlan(manifest, read, '16'))?.legacyOpenssl).toBe(false);
  });

  it('Vite: picks the script that runs vite, not build/preview', async () => {
    const { manifest, read } = await split({
      scripts: {
        build: 'vite build',
        preview: 'vite preview',
        start: 'serve -s dist',
        dev: 'vite',
      },
      dependencies: { react: '^18.0.0' },
      devDependencies: { vite: '^5.0.0' },
    });
    const plan = await frontendPlan(manifest, read, '20');
    expect(plan?.dev).toEqual({ script: 'dev', command: 'npm run dev' });
    expect(plan?.ports).toContain(5173);
    expect(plan?.legacyOpenssl).toBe(false);
  });

  it('frontend env: API URLs point at the backend, client URLs at the frontend', () => {
    const v = (key: string) => ({
      key,
      inferredType: 'url' as const,
      scope: 'frontend' as const,
      sources: [],
      documented: false,
    });
    const { values, entries } = frontendEnv(
      { envVars: [v('REACT_APP_API_URL'), v('VITE_SERVER_URL'), v('REACT_APP_CLIENT_URL')] },
      { seed: 's', port: 3000, backendPort: 8000 },
    );
    expect(values).toMatchObject({
      PORT: '3000',
      BROWSER: 'none',
      REACT_APP_API_URL: 'http://localhost:8000',
      VITE_SERVER_URL: 'http://localhost:8000',
      REACT_APP_CLIENT_URL: 'http://localhost:3000',
    });
    expect(entries.map((e) => e.key)).toEqual([
      'REACT_APP_API_URL',
      'VITE_SERVER_URL',
      'REACT_APP_CLIENT_URL',
    ]);
  });
});

describe('seed plan', () => {
  it("uses the project's seed script, never a destructive one", async () => {
    const { manifest, read } = await split(
      { dependencies: { react: '^18.0.0' } },
      {
        scripts: {
          start: 'node index.js',
          'data:destroy': 'node seeder -d',
          'data:import': 'node seeder',
        },
      },
    );
    expect(await seedPlan(manifest, read)).toEqual({
      dir: 'server',
      command: 'npm run data:import',
      label: 'npm run data:import',
    });
  });

  it('falls back to a seeder file, else none', async () => {
    const { manifest, read } = await split(
      { dependencies: { react: '^18.0.0' } },
      {},
      { 'server/seeder.js': "const User = require('./models/User'); User.insertMany([]);" },
    );
    expect(await seedPlan(manifest, read)).toMatchObject({ command: 'node seeder.js' });
    const none = await split({ dependencies: { react: '^18.0.0' } });
    expect(await seedPlan(none.manifest, none.read)).toBeNull();
  });
});

describe('crashes and root causes', () => {
  const log = [
    'Server starting...',
    '(node:12) Warning: something harmless',
    '/work/src/server/routes/users.js:3',
    "const x = require('./missing');",
    '',
    "Error: Cannot find module './missing'",
    'Require stack:',
    '- /work/src/server/index.js',
    '    at Module._resolveFilename (node:internal/modules/cjs/loader:1145:15)',
    '    at Module._load (node:internal/modules/cjs/loader:986:27)',
    '    at Object.<anonymous> (/work/src/server/routes/users.js:3:11)',
  ].join('\n');

  it('pulls the error line and its stack', () => {
    const c = extractCrash(log)!;
    expect(c.message).toBe("Error: Cannot find module './missing'");
    // "Require stack:" lines between the error and its frames are skipped.
    expect(c.stack).toEqual([
      'at Module._resolveFilename (node:internal/modules/cjs/loader:1145:15)',
      'at Module._load (node:internal/modules/cjs/loader:986:27)',
      'at Object.<anonymous> (/work/src/server/routes/users.js:3:11)',
    ]);
    const typed = extractCrash(
      "TypeError: Cannot read properties of undefined (reading 'x')\n    at start (/work/src/a.js:1:1)\n    at main (/work/src/b.js:2:2)\nafter",
    )!;
    expect(typed.stack).toEqual(['at start (/work/src/a.js:1:1)', 'at main (/work/src/b.js:2:2)']);
    expect(extractCrash('')).toBeNull();
  });

  it.each([
    [log, 'missing_module'],
    ['SyntaxError: Cannot use import statement outside a module', 'module_system'],
    ["Error: Cannot find module '@prisma/client'", 'build_required'],
    ['Error: Configuration property "mongoURI" is not defined', 'missing_config'],
    ['Error: listen EADDRINUSE: address already in use :::5000', 'port_in_use'],
    ['MongooseServerSelectionError: connect ECONNREFUSED 127.0.0.1:27017', 'database'],
    ['Error: connect ECONNREFUSED 127.0.0.1:6379', 'external_service'],
    ['Error: Node.js detected but native WebSocket not found.', 'node_version'],
    ["TypeError: Cannot read properties of undefined (reading 'x')", 'runtime_error'],
  ])('%s → %s', (text, category) => {
    expect(categorize(text, { outcome: 'exited', exitCode: 1 }).category).toBe(category);
  });

  it('silent exits and timeouts', () => {
    expect(categorize('', { outcome: 'exited', exitCode: 1 }).category).toBe('exited_silently');
    expect(categorize('done', { outcome: 'exited', exitCode: 0 }).category).toBe('exited_cleanly');
    expect(categorize('listening soon', { outcome: 'timeout' }).category).toBe('no_http');
    expect(categorize('x', { outcome: 'exited', killed: true }).category).toBe('sandbox_limit');
  });
});

describe('classify', () => {
  const c = (
    backendTier: 1 | 2 | 3 | 4,
    backendHealthy: boolean,
    hasFrontend: boolean,
    frontendHealthy: boolean,
  ) => classify({ backendTier, backendHealthy, hasFrontend, frontendHealthy });
  it('Running needs a real backend boot that stays up, plus the frontend when there is one', () => {
    expect(c(1, true, true, true)).toBe('running');
    expect(c(2, true, false, false)).toBe('running');
    expect(c(1, true, true, false)).toBe('partial');
    expect(c(3, true, true, true)).toBe('partial'); // harness only
    expect(c(1, false, true, true)).toBe('partial'); // backend crashed after start
    expect(c(4, false, true, false)).toBe('failed');
    expect(c(1, false, false, false)).toBe('failed');
  });
});

describe('run findings', () => {
  const boot = {
    tier: 1,
    label: 'Verified',
    plan: null,
    attempts: [],
    env: [],
    mocks: [],
    exitsBlocked: [],
    uncaught: [],
    mongo: { version: '7.0', redirects: [] },
    durationMs: 1,
  } as unknown as BootResult;
  const base: RunResult = {
    status: 'partial',
    label: 'Partially running',
    causes: [
      { part: 'frontend', category: 'frontend_build_failed', detail: 'Module not found: x' },
    ],
    boot,
    prebuild: null,
    backend: {
      port: 5000,
      portSource: 'listen',
      codePorts: [5000],
      startupMs: 2100,
      health: { ok: true, watchedMs: 61_000, alive: true, answering: true, status: 200 },
      crash: null,
    },
    frontend: {
      dir: 'client',
      tool: 'cra',
      mode: null,
      attempts: [],
      env: [],
      health: null,
      crash: { message: 'Module not found: x', stack: [], tail: [] },
    },
    seed: {
      source: 'generated',
      counts: { 'shop.users': 2 },
      inserted: 2,
      models: [{ name: 'User', collection: 'users', inserted: 2, how: 'model' }],
      loadErrors: [],
      log: '',
      durationMs: 1,
    },
    durationMs: 1,
  };

  it('status, one finding per cause with log evidence, seed info', () => {
    const { findings, evidence } = runFindings(base, {
      result: 'run.json',
      logs: { frontend: 'logs/run-frontend.log' },
      logText: { frontend: 'npm run build\nModule not found: x\nfailed' },
    });
    expect(findings.map((f) => [f.title, f.severity])).toEqual([
      ['Project only partly runs', 'medium'],
      ['Frontend: The frontend build failed', 'medium'],
      ['Database seeded with generated sample documents', 'info'],
    ]);
    expect(findings[0]!.detail).toContain('Backend answered on port 5000');
    const cite = evidence.find((e) => e.kind === 'log');
    expect(cite).toMatchObject({ logKey: 'logs/run-frontend.log', lines: [1, 3] });
    for (const f of findings) expect(f.evidence.length).toBeGreaterThan(0);
  });
});
