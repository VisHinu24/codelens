import type { ProjectTree } from '../tree';
import { isInside, joinPath, type Pkg } from './packages';

export function detectFrontendTool(
  tree: ProjectTree,
  pkg: Pkg,
): 'cra' | 'vite' | 'webpack' | 'unknown' {
  if (pkg.deps.has('react-scripts') || pkg.deps.has('@craco/craco')) return 'cra';
  const hasConfig = (base: string) =>
    ['.js', '.ts', '.mjs', '.cjs'].some((ext) => tree.has(joinPath(pkg.dir, `${base}${ext}`)));
  if (pkg.deps.has('vite') || hasConfig('vite.config')) return 'vite';
  if (pkg.deps.has('webpack') || hasConfig('webpack.config')) return 'webpack';
  return 'unknown';
}

export function detectFrontendLanguage(tree: ProjectTree, pkg: Pkg): 'js' | 'ts' {
  if (pkg.deps.has('typescript') || tree.has(joinPath(pkg.dir, 'tsconfig.json'))) return 'ts';
  return tree.files.some((f) => f.endsWith('.tsx') && isInside(f, pkg.dir)) ? 'ts' : 'js';
}

const PREFERRED_NAMES = ['client', 'frontend', 'web', 'app', 'ui'];

/** When a repo has several React apps (e.g. client + admin), pick the main one. */
export function pickFrontend(frontends: Pkg[], notes: string[]): Pkg | undefined {
  if (frontends.length <= 1) return frontends[0];
  const score = (p: Pkg) => {
    const name = p.dir.split('/').pop()!.toLowerCase();
    const i = PREFERRED_NAMES.indexOf(name);
    return i === -1 ? PREFERRED_NAMES.length : i;
  };
  const sorted = [...frontends].sort((a, b) => score(a) - score(b) || a.dir.localeCompare(b.dir));
  notes.push(
    `Several React apps found (${sorted.map((p) => p.dir).join(', ')}); using ${sorted[0]!.dir} as the frontend`,
  );
  return sorted[0];
}
