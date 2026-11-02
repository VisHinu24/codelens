import {
  MANIFEST_SCHEMA_VERSION,
  ProjectManifestSchema,
  type GitSignals,
  type Layout,
  type ProjectManifest,
} from '@codelens/shared';
import type { ProjectTree } from '../tree';
import { detectLanguage, detectMongo, resolveBackendEntry } from './backend';
import { detectFrontendLanguage, detectFrontendTool, pickFrontend } from './frontend';
import { detectNodeVersion } from './node-version';
import {
  declaresWorkspaces,
  isExpressBackend,
  isInside,
  isReactFrontend,
  readPackages,
  type Pkg,
} from './packages';
import { detectPackageManager } from './package-manager';
import { unsupportedReasons } from './stack';

export type DetectInput = {
  source: ProjectManifest['source'];
  git?: GitSignals;
  /** Date of the checked-out commit, used to guess the Node version. */
  commitDate?: Date;
  /** Ignored folders skipped before the tree was loaded (by git checkout or zip extraction). */
  ignoredDirs?: readonly string[];
  /** Observations from fetching the project, added to the manifest notes. */
  notes?: readonly string[];
};

function commonDir(a: string, b: string) {
  const pa = a === '.' ? [] : a.split('/');
  const pb = b === '.' ? [] : b.split('/');
  const out: string[] = [];
  for (let i = 0; i < Math.min(pa.length, pb.length) && pa[i] === pb[i]; i++) out.push(pa[i]!);
  return out.length ? out.join('/') : '.';
}

/**
 * Students often keep a copy of express in a root package.json that only runs
 * `concurrently` or `node server/index.js`. If the root's entry lives inside a nested
 * backend (or it has none), the nested package is the real backend.
 */
async function dedupeBackends(tree: ProjectTree, backends: Pkg[]) {
  if (backends.length < 2) return backends;
  const nested = backends.filter((b) => b.dir !== '.');
  const root = backends.find((b) => b.dir === '.');
  if (!root || nested.length === 0) return backends;
  const entry = await resolveBackendEntry(tree, root);
  const rootServesItself = entry !== null && !nested.some((n) => isInside(entry, n.dir));
  return rootServesItself ? backends : nested;
}

export async function detectProject(
  tree: ProjectTree,
  input: DetectInput,
): Promise<ProjectManifest> {
  const notes: string[] = [...(input.notes ?? [])];
  const pkgs = await readPackages(tree, notes);

  const frontends = pkgs.filter(isReactFrontend);
  const backends = await dedupeBackends(tree, pkgs.filter(isExpressBackend));
  const reasons = unsupportedReasons({ pkgs, frontends, backends, notes });

  const backend = backends[0];
  // A separate React package wins; otherwise a package with both React and Express is full-stack.
  const pureFrontends = frontends.filter((f) => !backends.includes(f));
  const frontend = pureFrontends.length
    ? pickFrontend(pureFrontends, notes)
    : backend && frontends.includes(backend)
      ? backend
      : undefined;

  const workspaceRoot =
    pkgs.find(declaresWorkspaces) ??
    (tree.has('pnpm-workspace.yaml') ? pkgs.find((p) => p.dir === '.') : undefined);

  let layout: Layout = 'unknown';
  let rootDir = '.';
  if (frontend && backend) {
    if (workspaceRoot && frontend.dir !== backend.dir) {
      layout = 'workspaces';
      rootDir = workspaceRoot.dir;
    } else if (frontend.dir === backend.dir) {
      layout = 'single_package';
      rootDir = backend.dir;
    } else if (isInside(frontend.dir, backend.dir)) {
      layout = 'root_server_nested_client';
      rootDir = backend.dir;
    } else {
      layout = 'split_folders';
      rootDir = commonDir(frontend.dir, backend.dir);
    }
  } else if (pkgs.length) {
    rootDir =
      backend?.dir ?? frontend?.dir ?? (pkgs.some((p) => p.dir === '.') ? '.' : pkgs[0]!.dir);
  }

  const dirs = [...new Set([rootDir, backend?.dir, frontend?.dir].filter((d): d is string => !!d))];
  const packageManager = await detectPackageManager(tree, dirs, pkgs, notes);
  const node = await detectNodeVersion(tree, {
    dirs: [...new Set([backend?.dir, rootDir, frontend?.dir].filter((d): d is string => !!d))],
    pkgs,
    lockfile: packageManager.lockfile,
    commitDate: input.commitDate,
    notes,
  });

  const entryFile = backend ? await resolveBackendEntry(tree, backend) : null;
  if (backend && !entryFile) notes.push(`Could not find the backend entry file in ${backend.dir}`);
  const ignoredDirs = [...new Set([...tree.ignoredDirs, ...(input.ignoredDirs ?? [])])].sort();
  if (ignoredDirs.includes('node_modules')) {
    notes.push('node_modules is committed to the repository');
  }

  const role = (p: Pkg) =>
    p === backend && p === frontend
      ? ('root' as const)
      : p === backend
        ? ('backend' as const)
        : p === frontend || frontends.includes(p)
          ? ('frontend' as const)
          : p.dir === rootDir
            ? ('root' as const)
            : ('unknown' as const);

  const manifest: ProjectManifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    source: input.source,
    supported: reasons.length === 0,
    rootDir,
    unsupportedReasons: reasons,
    layout,
    packageManager,
    node,
    packages: pkgs.map((p) => ({
      dir: p.dir,
      name: p.json.name,
      role: role(p),
      scripts: p.json.scripts ?? {},
      dependencies: Object.keys(p.json.dependencies ?? {}).sort(),
      devDependencies: Object.keys(p.json.devDependencies ?? {}).sort(),
    })),
    frontend: frontend
      ? {
          dir: frontend.dir,
          tool: detectFrontendTool(tree, frontend),
          language: detectFrontendLanguage(tree, frontend),
        }
      : undefined,
    backend: backend
      ? {
          dir: backend.dir,
          entryFile,
          language: detectLanguage(tree, backend, entryFile),
          mongo: detectMongo(backend),
        }
      : undefined,
    stats: {
      fileCount: tree.files.length,
      totalBytes: tree.totalBytes,
      ignoredDirs,
    },
    git: input.git,
    notes,
    // Filled in by static analysis (Phase 3).
    envVars: [],
    routes: [],
    models: [],
    pages: [],
    apiCalls: [],
    components: [],
  };
  return ProjectManifestSchema.parse(manifest);
}
