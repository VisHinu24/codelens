import { describe, expect, it } from 'vitest';
import { memoryTree } from '../tree';
import { detectProject } from './index';
import { ageHint, majorsForRange, parseNvmrc } from './node-version';

const source = { type: 'url' as const, repoUrl: 'https://github.com/acme/shop' };
const pkg = (deps: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ dependencies: deps, ...extra });

const detect = (files: Record<string, string>, commitDate?: Date) =>
  detectProject(memoryTree(files), { source, commitDate });

describe('layout', () => {
  it('split folders: client/ + server/', async () => {
    const m = await detect({
      'client/package.json': pkg({ react: '^18', 'react-scripts': '5' }),
      'client/src/App.js': '',
      'server/package.json': pkg(
        { express: '^4', mongoose: '^7' },
        { scripts: { start: 'node index.js' } },
      ),
      'server/index.js': 'app.listen(5000)',
      'server/package-lock.json': '{"lockfileVersion": 3}',
    });
    expect(m).toMatchObject({
      supported: true,
      layout: 'split_folders',
      rootDir: '.',
      frontend: { dir: 'client', tool: 'cra', language: 'js' },
      backend: { dir: 'server', entryFile: 'server/index.js', mongo: 'mongoose', language: 'js' },
      packageManager: { name: 'npm', lockfile: 'server/package-lock.json' },
    });
  });

  it('split folders inside a wrapper folder', async () => {
    const m = await detect({
      'MyApp/frontend/package.json': pkg({ react: '^18', vite: '^5' }),
      'MyApp/backend/package.json': pkg({ express: '^4', mongodb: '^6' }),
      'MyApp/backend/server.js': 'app.listen(1)',
    });
    expect(m).toMatchObject({
      layout: 'split_folders',
      rootDir: 'MyApp',
      frontend: { tool: 'vite' },
      backend: { mongo: 'native', entryFile: 'MyApp/backend/server.js' },
    });
  });

  it('root server + nested client', async () => {
    const m = await detect({
      'package.json': pkg({ express: '^4', mongoose: '^8' }, { main: 'server.js' }),
      'server.js': 'app.listen(3000)',
      'client/package.json': pkg({ react: '^18', vite: '^5', typescript: '^5' }),
      'client/src/main.tsx': '',
    });
    expect(m).toMatchObject({
      layout: 'root_server_nested_client',
      frontend: { dir: 'client', language: 'ts' },
      backend: { dir: '.', entryFile: 'server.js' },
    });
  });

  it('root package that only orchestrates a nested backend is not a second backend', async () => {
    const m = await detect({
      'package.json': pkg(
        { express: '^4', concurrently: '^8' },
        {
          scripts: {
            dev: 'concurrently "npm run server" "npm run client"',
            server: 'node backend/server.js',
          },
        },
      ),
      'backend/package.json': pkg({ express: '^4', mongoose: '^8' }),
      'backend/server.js': 'app.listen(1)',
      'frontend/package.json': pkg({ react: '^18', 'react-scripts': '5' }),
    });
    expect(m.supported).toBe(true);
    expect(m.layout).toBe('split_folders');
    expect(m.backend?.dir).toBe('backend');
  });

  it('workspaces', async () => {
    const m = await detect({
      'package.json': pkg({}, { workspaces: ['apps/*'], packageManager: 'yarn@4.1.0' }),
      'apps/web/package.json': pkg({ react: '^18', vite: '^5' }),
      'apps/api/package.json': pkg(
        { express: '^4', mongoose: '^8' },
        { scripts: { dev: 'tsx watch src/index.ts' } },
      ),
      'apps/api/src/index.ts': 'app.listen(1)',
    });
    expect(m).toMatchObject({
      layout: 'workspaces',
      rootDir: '.',
      packageManager: { name: 'yarn_berry', source: 'package_manager_field' },
      backend: { entryFile: 'apps/api/src/index.ts', language: 'ts' },
    });
  });

  it('pnpm workspace file', async () => {
    const m = await detect({
      'package.json': pkg({}),
      'pnpm-workspace.yaml': 'packages:\n  - packages/*',
      'pnpm-lock.yaml': '',
      'packages/client/package.json': pkg({ react: '^18' }),
      'packages/server/package.json': pkg({ express: '^4', mongoose: '^8' }),
    });
    expect(m.layout).toBe('workspaces');
    expect(m.packageManager).toMatchObject({ name: 'pnpm', lockfile: 'pnpm-lock.yaml' });
  });

  it('single package: Express serves the React build', async () => {
    const m = await detect({
      'package.json': pkg(
        { express: '^4', react: '^18', 'react-dom': '^18', mongoose: '^8' },
        { scripts: { start: 'node server/index.js' } },
      ),
      'server/index.js': "app.use(express.static('build')); app.listen(8080)",
      'yarn.lock': '# yarn lockfile v1\n',
    });
    expect(m).toMatchObject({
      layout: 'single_package',
      backend: { dir: '.', entryFile: 'server/index.js' },
      frontend: { dir: '.' },
      packageManager: { name: 'yarn_classic' },
    });
  });
});

describe('unsupported stacks get a reason', () => {
  it.each([
    [{ 'package.json': pkg({ next: '14', react: '18' }) }, /Next\.js/],
    [{ 'package.json': pkg({ '@nestjs/core': '10' }) }, /NestJS/],
    [{ 'package.json': pkg({ 'react-native': '0.74', react: '18' }) }, /React Native/],
    [
      {
        'client/package.json': pkg({ react: '18' }),
        'server/package.json': pkg({ express: '4', '@apollo/server': '4', mongoose: '8' }),
      },
      /GraphQL/,
    ],
    [
      {
        'client/package.json': pkg({ vue: '3' }),
        'server/package.json': pkg({ express: '4', mongoose: '8' }),
      },
      /Vue, not React/,
    ],
    [
      { 'client/package.json': pkg({ react: '18' }), 'server/package.json': pkg({ fastify: '4' }) },
      /Fastify, not Express/,
    ],
    [
      {
        'client/package.json': pkg({ react: '18' }),
        'server/package.json': pkg({ express: '4', pg: '8' }),
      },
      /SQL database \(pg\)/,
    ],
    [
      {
        'web/package.json': pkg({ react: '18' }),
        'api/package.json': pkg({ express: '4', mongoose: '8' }),
        'admin-api/package.json': pkg({ express: '4', mongoose: '8' }),
      },
      /More than one Express backend/,
    ],
    [{ 'main.py': 'print(1)' }, /No package\.json/],
    [{ 'package.json': pkg({ express: '4', mongoose: '8' }) }, /No React frontend/],
  ])('%#', async (files, reason) => {
    const m = await detect(files as Record<string, string>);
    expect(m.supported).toBe(false);
    expect(m.unsupportedReasons.join(' | ')).toMatch(reason);
  });
});

describe('package manager', () => {
  const base = {
    'client/package.json': pkg({ react: '18' }),
    'server/package.json': pkg({ express: '4', mongoose: '8' }),
  };

  it('defaults to npm without a lockfile', async () => {
    expect((await detect(base)).packageManager).toEqual({ name: 'npm', source: 'default' });
  });

  it('tells yarn berry from classic by the lockfile', async () => {
    const m = await detect({ ...base, 'server/yarn.lock': '__metadata:\n  version: 6\n' });
    expect(m.packageManager.name).toBe('yarn_berry');
  });

  it('notes mixed lockfiles', async () => {
    const m = await detect({ ...base, 'server/yarn.lock': '', 'client/package-lock.json': '{}' });
    expect(m.notes.join(' ')).toMatch(/More than one kind of lockfile/);
  });
});

describe('node version', () => {
  const base = {
    'client/package.json': pkg({ react: '18' }),
    'server/package.json': pkg({ express: '4', mongoose: '8' }, { engines: { node: '18.x' } }),
  };

  it('.nvmrc wins over engines', async () => {
    const m = await detect({ ...base, '.nvmrc': 'v20.11.0\n' });
    expect(m.node).toMatchObject({ version: '20', source: 'nvmrc' });
  });

  it('uses engines.node', async () => {
    expect((await detect(base)).node).toMatchObject({
      version: '18',
      source: 'engines',
      requested: '18.x',
    });
  });

  it('open-ended engines use the commit age when it fits', async () => {
    const files = {
      ...base,
      'server/package.json': pkg({ express: '4', mongoose: '8' }, { engines: { node: '>=14' } }),
    };
    expect((await detect(files, new Date('2021-06-01'))).node.version).toBe('16');
    expect((await detect(files)).node.version).toBe('22');
  });

  it('falls back to lockfile age, then 20', async () => {
    const plain = {
      'client/package.json': pkg({ react: '18' }),
      'server/package.json': pkg({ express: '4', mongoose: '8' }),
    };
    expect(
      (await detect({ ...plain, 'server/package-lock.json': '{"lockfileVersion": 1}' })).node,
    ).toMatchObject({
      version: '16',
      source: 'lockfile_age',
    });
    expect((await detect(plain)).node).toEqual({ version: '20', source: 'default' });
  });

  it('parses .nvmrc forms and clamps to supported versions', async () => {
    expect(parseNvmrc('lts/hydrogen')).toBe(18);
    expect(parseNvmrc('v14.21.3')).toBe(14);
    expect(parseNvmrc('lts/*')).toBe(22);
    const m = await detect({ ...base, '.nvmrc': '14' });
    expect(m.node.version).toBe('16');
    expect(m.notes.join(' ')).toMatch(/Node 14; using Node 16/);
  });

  it('helpers', () => {
    expect(majorsForRange('^18 || ^20')).toEqual([18, 20]);
    expect(majorsForRange('not a range')).toBeNull();
    expect(ageHint({ lockfileVersion: 2 })).toBe(18);
  });
});

describe('backend entry', () => {
  const withServer = (scripts: Record<string, string>, files: Record<string, string>) =>
    detect({
      'client/package.json': pkg({ react: '18' }),
      'server/package.json': pkg({ express: '4', mongoose: '8' }, { scripts }),
      ...files,
    });

  it('follows nodemon and cd in scripts', async () => {
    expect(
      (await withServer({ dev: 'nodemon src/app.js' }, { 'server/src/app.js': '' })).backend
        ?.entryFile,
    ).toBe('server/src/app.js');
  });

  it('maps a missing dist build back to its TypeScript source', async () => {
    const m = await withServer({ start: 'node dist/server.js' }, { 'server/src/server.ts': '' });
    expect(m.backend).toMatchObject({ entryFile: 'server/src/server.ts', language: 'ts' });
  });

  it('falls back to a conventional file that calls listen()', async () => {
    const m = await withServer(
      {},
      { 'server/index.js': 'require("./app")', 'server/app.js': 'app.listen(1)' },
    );
    expect(m.backend?.entryFile).toBe('server/app.js');
  });

  it('records a missing entry as null with a note', async () => {
    const m = await withServer({}, {});
    expect(m.backend?.entryFile).toBeNull();
    expect(m.notes.join(' ')).toMatch(/Could not find the backend entry/);
  });
});

describe('hidden folders', () => {
  it('ignores packages inside dot-folders such as .archive', async () => {
    const m = await detect({
      '.archive-old-next/package.json': pkg({ next: '13', react: '18' }),
      'client/package.json': pkg({ react: '18' }),
      'server/package.json': pkg({ express: '4', mongoose: '8' }),
    });
    expect(m.supported).toBe(true);
    expect(m.packages.map((p) => p.dir)).toEqual(['client', 'server']);
  });
});

describe('stats', () => {
  it('records a committed node_modules without counting it', async () => {
    const m = await detect({
      'client/package.json': pkg({ react: '18' }),
      'server/package.json': pkg({ express: '4', mongoose: '8' }),
      'server/node_modules/express/package.json': '{}',
    });
    expect(m.stats.fileCount).toBe(2);
    expect(m.stats.ignoredDirs).toEqual(['node_modules']);
    expect(m.notes.join(' ')).toMatch(/node_modules is committed/);
  });
});
