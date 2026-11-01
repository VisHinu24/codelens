import type { PackageManager } from '@codelens/shared';
import type { ProjectTree } from '../tree';
import { joinPath, type Pkg } from './packages';

export type PackageManagerResult = {
  name: PackageManager;
  lockfile?: string;
  source: 'package_manager_field' | 'lockfile' | 'default';
};

/** `"packageManager": "pnpm@8.15.0"` (Corepack). */
function fromField(value: string | undefined): PackageManager | null {
  const m = value?.match(/^(npm|yarn|pnpm)@(\d+)/);
  if (!m) return null;
  if (m[1] === 'yarn') return Number(m[2]) >= 2 ? 'yarn_berry' : 'yarn_classic';
  return m[1] as PackageManager;
}

async function yarnFlavour(
  tree: ProjectTree,
  lockfile: string,
  dir: string,
): Promise<PackageManager> {
  if (tree.has(joinPath(dir, '.yarnrc.yml'))) return 'yarn_berry';
  return /^__metadata:/m.test((await tree.read(lockfile)) ?? '') ? 'yarn_berry' : 'yarn_classic';
}

/**
 * Order: Corepack `packageManager` field, then lockfiles (project root first, then
 * backend and frontend folders), then npm as the default.
 */
export async function detectPackageManager(
  tree: ProjectTree,
  dirs: string[],
  pkgs: Pkg[],
  notes: string[],
): Promise<PackageManagerResult> {
  for (const dir of dirs) {
    const name = fromField(pkgs.find((p) => p.dir === dir)?.json.packageManager);
    if (name) return { name, source: 'package_manager_field' };
  }

  const found: Array<{ dir: string; file: string; kind: 'pnpm' | 'yarn' | 'npm' }> = [];
  for (const dir of dirs) {
    for (const [file, kind] of [
      ['pnpm-lock.yaml', 'pnpm'],
      ['yarn.lock', 'yarn'],
      ['package-lock.json', 'npm'],
      ['npm-shrinkwrap.json', 'npm'],
    ] as const) {
      const path = joinPath(dir, file);
      if (tree.has(path)) found.push({ dir, file: path, kind });
    }
  }
  const kinds = [...new Set(found.map((f) => f.kind))];
  if (kinds.length > 1) {
    notes.push(`More than one kind of lockfile found (${found.map((f) => f.file).join(', ')})`);
  }

  const first = found[0];
  if (!first) return { name: 'npm', source: 'default' };
  const name = first.kind === 'yarn' ? await yarnFlavour(tree, first.file, first.dir) : first.kind;
  return { name, lockfile: first.file, source: 'lockfile' };
}
