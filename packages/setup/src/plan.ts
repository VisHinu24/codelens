/** Which folders to install, with which package manager, and the ladder of commands for each. */
import { SANDBOX_SRC } from '@codelens/sandbox';
import type { PackageManager, ProjectManifest } from '@codelens/shared';

export type InstallTarget = {
  /** Folder relative to the repo root (`.` for the root). */
  dir: string;
  pm: PackageManager;
  /** Lockfile in that folder, if any. */
  lockfile: string | null;
};

export type Rung = 'lockfile' | 'plain' | 'legacy_peer_deps';
export type Step = { rung: Rung; command: string; env?: Record<string, string> };

const LOCKFILES: Array<[string, 'pnpm' | 'yarn' | 'npm']> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

const at = (dir: string, file: string) => (dir === '.' ? file : `${dir}/${file}`);

/**
 * Workspaces and single packages install once at their root. Split layouts install each
 * package folder (root first if it has its own dependencies, then backend, then frontend).
 */
export function planInstall(
  manifest: ProjectManifest,
  files: ReadonlySet<string>,
): InstallTarget[] {
  const hasPkg = (dir: string) => files.has(at(dir, 'package.json'));
  const hasDeps = (dir: string) => {
    const p = manifest.packages.find((x) => x.dir === dir);
    return !!p && p.dependencies.length + p.devDependencies.length > 0;
  };

  let dirs: string[];
  if (manifest.layout === 'workspaces' || manifest.layout === 'single_package') {
    dirs = [manifest.rootDir];
  } else {
    dirs = [...new Set([manifest.rootDir, manifest.backend?.dir, manifest.frontend?.dir])]
      .filter((d): d is string => !!d)
      .filter(
        (d) => hasPkg(d) && (d !== manifest.rootDir || hasDeps(d) || d === manifest.backend?.dir),
      );
  }

  return dirs.filter(hasPkg).map((dir) => {
    const found = LOCKFILES.find(([f]) => files.has(at(dir, f)));
    let pm: PackageManager = manifest.packageManager.name;
    if (found) {
      const [file, kind] = found;
      if (kind !== 'yarn') pm = kind;
      else {
        const berry =
          manifest.packageManager.name === 'yarn_berry' ||
          files.has(at(dir, '.yarnrc.yml')) ||
          files.has(at(manifest.rootDir, '.yarnrc.yml'));
        pm = berry ? 'yarn_berry' : 'yarn_classic';
      }
      return { dir, pm, lockfile: at(dir, file) };
    }
    return { dir, pm, lockfile: null };
  });
}

const NPM = '--no-audit --no-fund --foreground-scripts';

/** Ladder steps for one folder: lockfile install → plain install → relaxed peer deps. */
export function stepsFor(target: InstallTarget): Step[] {
  const steps: Step[] = [];
  switch (target.pm) {
    case 'npm':
      if (target.lockfile) steps.push({ rung: 'lockfile', command: `npm ci ${NPM}` });
      steps.push({ rung: 'plain', command: `npm install ${NPM}` });
      steps.push({ rung: 'legacy_peer_deps', command: `npm install --legacy-peer-deps ${NPM}` });
      break;
    case 'yarn_classic':
      if (target.lockfile) {
        steps.push({
          rung: 'lockfile',
          command: 'yarn install --frozen-lockfile --non-interactive --network-timeout 600000',
        });
      }
      steps.push({
        rung: 'plain',
        command: 'yarn install --non-interactive --network-timeout 600000',
      });
      // Yarn 1 doesn't fail on peer deps; its common blocker is "engine incompatible".
      steps.push({
        rung: 'legacy_peer_deps',
        command: 'yarn install --non-interactive --ignore-engines --network-timeout 600000',
      });
      break;
    case 'yarn_berry':
      if (target.lockfile) steps.push({ rung: 'lockfile', command: 'yarn install --immutable' });
      steps.push({
        rung: 'plain',
        command: 'yarn install',
        env: { YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' },
      });
      break;
    case 'pnpm':
      if (target.lockfile)
        steps.push({ rung: 'lockfile', command: 'pnpm install --frozen-lockfile' });
      steps.push({ rung: 'plain', command: 'pnpm install --no-frozen-lockfile' });
      steps.push({
        rung: 'legacy_peer_deps',
        command:
          'pnpm install --no-frozen-lockfile --config.strict-peer-dependencies=false --config.auto-install-peers=true',
      });
      break;
  }
  return steps;
}

/** Shell command that rewrites public registry hosts in a yarn.lock to the npm proxy. */
export function yarnLockToProxy(lockfile: string, registry: string) {
  const to = registry.replace(/\/$/, '');
  const file = `${SANDBOX_SRC}/${lockfile}`.replace(/'/g, `'\\''`);
  return `sed -i -E 's#https?://registry\\.(yarnpkg\\.com|npmjs\\.org)#${to}#g' '${file}'`;
}

/**
 * Set for every install. These skip big downloads (browsers, Cypress) that would fail
 * without internet anyway and aren't needed to evaluate an API, and keep tools non-interactive.
 */
export const INSTALL_ENV: Record<string, string> = {
  CI: 'true',
  NODE_ENV: 'development',
  HUSKY: '0',
  PUPPETEER_SKIP_DOWNLOAD: 'true',
  PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: 'true',
  CYPRESS_INSTALL_BINARY: '0',
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  ADBLOCK: '1',
  DISABLE_OPENCOLLECTIVE: '1',
  npm_config_progress: 'false',
  YARN_ENABLE_PROGRESS_BARS: 'false',
};
