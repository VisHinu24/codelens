import { detectProject, memoryTree } from '@codelens/analyzers';
import { describe, expect, it } from 'vitest';
import { classifyFailure } from './classify';
import { nodeAlternatives, requiredNodeFromLogs } from './ladder';
import { planInstall, stepsFor, yarnLockToProxy } from './plan';

const pkg = (deps: Record<string, string>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ dependencies: deps, ...extra });

async function plan(files: Record<string, string>) {
  const tree = memoryTree(files);
  const manifest = await detectProject(tree, { source: { type: 'zip' } });
  return planInstall(manifest, new Set(tree.files));
}

describe('planInstall', () => {
  it('split folders: one target per package, with its own lockfile', async () => {
    expect(
      await plan({
        'client/package.json': pkg({ react: '18' }),
        'client/yarn.lock': '# yarn lockfile v1\n',
        'server/package.json': pkg({ express: '4', mongoose: '8' }),
        'server/package-lock.json': '{}',
      }),
    ).toEqual([
      { dir: 'server', pm: 'npm', lockfile: 'server/package-lock.json' },
      { dir: 'client', pm: 'yarn_classic', lockfile: 'client/yarn.lock' },
    ]);
  });

  it('root server + nested client: root first', async () => {
    const t = await plan({
      'package.json': pkg({ express: '4', mongoose: '8' }),
      'package-lock.json': '{}',
      'client/package.json': pkg({ react: '18' }),
    });
    expect(t.map((x) => [x.dir, x.lockfile])).toEqual([
      ['.', 'package-lock.json'],
      ['client', null],
    ]);
  });

  it('skips a root package.json with no dependencies (just scripts)', async () => {
    const t = await plan({
      'package.json': JSON.stringify({ scripts: { dev: 'concurrently' } }),
      'client/package.json': pkg({ react: '18' }),
      'server/package.json': pkg({ express: '4', mongoose: '8' }),
    });
    expect(t.map((x) => x.dir)).toEqual(['server', 'client']);
  });

  it('workspaces install once at the root', async () => {
    const t = await plan({
      'package.json': pkg({}, { workspaces: ['apps/*'] }),
      'pnpm-lock.yaml': '',
      'apps/web/package.json': pkg({ react: '18' }),
      'apps/api/package.json': pkg({ express: '4', mongoose: '8' }),
    });
    expect(t).toEqual([{ dir: '.', pm: 'pnpm', lockfile: 'pnpm-lock.yaml' }]);
  });
});

describe('stepsFor', () => {
  it('npm: ci → install → legacy peer deps', () => {
    expect(
      stepsFor({ dir: '.', pm: 'npm', lockfile: 'package-lock.json' }).map((s) => s.rung),
    ).toEqual(['lockfile', 'plain', 'legacy_peer_deps']);
    expect(stepsFor({ dir: '.', pm: 'npm', lockfile: null }).map((s) => s.rung)).toEqual([
      'plain',
      'legacy_peer_deps',
    ]);
  });

  it('every package manager gets a frozen-lockfile first step', () => {
    for (const pm of ['yarn_classic', 'yarn_berry', 'pnpm'] as const) {
      const first = stepsFor({ dir: '.', pm, lockfile: 'x' })[0]!;
      expect(first.rung).toBe('lockfile');
      expect(first.command).toMatch(/frozen-lockfile|immutable/);
    }
  });
});

describe('classifyFailure', () => {
  it.each([
    [
      'npm ERR! `npm ci` can only install packages when your package.json and package-lock.json are in sync',
      'lockfile_out_of_sync',
    ],
    [
      'npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree',
      'peer_dependency_conflict',
    ],
    ['error bcrypt@3.0.0: The engine "node" is incompatible with this module.', 'engine_mismatch'],
    [
      'npm ERR! code ETARGET\nnpm ERR! notarget No matching version found for foo@^9.9.9',
      'package_not_found',
    ],
    [
      "npm ERR! git dep preparation failed\nfatal: unable to access 'https://github.com/x/y.git/': Could not resolve host",
      'network_blocked',
    ],
    ['gyp ERR! build error\ngyp ERR! stack Error: `make` failed', 'native_build_failed'],
    ['npm ERR! code ELIFECYCLE\nnpm ERR! foo@1.0.0 postinstall: `node setup.js`', 'script_failed'],
    ['npm ERR! code EJSONPARSE', 'invalid_package_json'],
    ['something odd', 'unknown'],
  ])('%s → %s', (log, expected) => {
    expect(classifyFailure(log, 1)).toBe(expected);
  });

  it('uses the kill reason first', () => {
    expect(classifyFailure('', null, 'timeout')).toBe('timeout');
    expect(classifyFailure('', null, 'limit')).toBe('sandbox_limit');
  });
});

describe('nodeAlternatives', () => {
  it('prefers versions the engines range allows, then the nearest (older first)', () => {
    expect(nodeAlternatives('20')).toEqual(['18', '22']);
    expect(nodeAlternatives('20', '^16')).toEqual(['16', '18']);
    expect(nodeAlternatives('16')).toEqual(['18', '20']);
  });
});

describe('requiredNodeFromLogs', () => {
  it('reads the required range from npm, yarn and pnpm errors', () => {
    expect(requiredNodeFromLogs(['npm error notsup Required: {"node":"16.x"}'])).toBe('16.x');
    expect(
      requiredNodeFromLogs([
        'error foo@1.0.0: The engine "node" is incompatible with this module. Expected version ">=18". Got "16.20.2"',
      ]),
    ).toBe('>=18');
    expect(
      requiredNodeFromLogs(['ERR_PNPM_UNSUPPORTED_ENGINE  Expected version: ^16.0.0\nGot: v20']),
    ).toBe('^16.0.0');
    expect(requiredNodeFromLogs(['nothing here'])).toBeUndefined();
  });
});

describe('classifier edge cases from the benchmark', () => {
  it('ignores the echoed command line', () => {
    expect(classifyFailure('$ pnpm install --frozen-lockfile\nsomething odd', 1)).toBe('unknown');
  });
  it('old pnpm on new Node is a Node version problem', () => {
    expect(classifyFailure('WARN GET http://npm-proxy:4873/qs error (ERR_INVALID_THIS)', 1)).toBe(
      'engine_mismatch',
    );
  });
  it('corepack download errors are network problems', () => {
    expect(
      classifyFailure(
        'Error: Server answered with HTTP 404 when performing the request to http://x/pnpm/9',
        1,
      ),
    ).toBe('network_blocked');
  });
});

describe('yarnLockToProxy', () => {
  it('rewrites public registry hosts to the proxy', () => {
    expect(yarnLockToProxy('client/yarn.lock', 'http://npm-proxy:4873/')).toBe(
      "sed -i -E 's#https?://registry\\.(yarnpkg\\.com|npmjs\\.org)#http://npm-proxy:4873#g' '/work/src/client/yarn.lock'",
    );
  });
});

describe('blocked git dependencies', () => {
  it('npm ssh/ls-remote failures are network_blocked', () => {
    expect(
      classifyFailure(
        'npm error command git --no-replace-objects ls-remote ssh://git@github.com/x/y.git\nnpm error ssh: not found',
        128,
      ),
    ).toBe('network_blocked');
  });
});
