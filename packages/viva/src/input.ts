/** What M8 reads: earlier stages' outputs as plain data. */
import type { ProjectManifest } from '@codelens/shared';
import type { FunctionInfo } from '@codelens/understanding';

export type VivaInput = {
  manifest: ProjectManifest;
  functions: readonly FunctionInfo[];
  lineCounts: ReadonlyMap<string, number>;
  /** Source text of project files (questions are written from the code itself). */
  fileText: (file: string) => string | undefined;
  /** Major versions of the frameworks whose behaviour answers depend on (`majorVersions`). */
  versions?: FrameworkVersions;
  /** M6's feature map, to say which feature a question's code belongs to. */
  features?: readonly VivaFeature[];
};

/** The parts of an M6 feature the viva uses. */
export type VivaFeature = {
  name: string;
  /** Resource key the feature was grouped by (`home` and `root` are catch-all groups). */
  key?: string;
  pages: ReadonlyArray<{ file: string | null }>;
  routes: ReadonlyArray<{ handler: { file: string }; owned: boolean }>;
  models: readonly string[];
};

export type FrameworkVersions = { express?: string; mongoose?: string; react?: string };

/**
 * Major versions from the project's package.json files, e.g. `{ express: '4' }`. Behaviour the
 * expected answers rely on changes between them (Express 5 catches rejected async handlers).
 */
export function majorVersions(packageJsons: readonly string[]): FrameworkVersions {
  const out: FrameworkVersions = {};
  for (const text of packageJsons) {
    let pkg: { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    try {
      pkg = JSON.parse(text) as typeof pkg;
    } catch {
      continue;
    }
    const deps = { ...pkg.devDependencies, ...pkg.dependencies };
    for (const name of ['express', 'mongoose', 'react'] as const) {
      const range = deps[name];
      const major = typeof range === 'string' ? /(\d+)/.exec(range)?.[1] : undefined;
      if (major && !out[name]) out[name] = major;
    }
  }
  return out;
}

export const versionsText = (v: FrameworkVersions | undefined) => {
  const parts = [
    v?.express && `Express ${v.express}`,
    v?.mongoose && `Mongoose ${v.mongoose}`,
    v?.react && `React ${v.react}`,
  ].filter(Boolean);
  return parts.length ? `Versions: ${parts.join(', ')}.` : '';
};
