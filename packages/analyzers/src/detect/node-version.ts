import { NODE_VERSIONS } from '@codelens/shared';
import semver from 'semver';
import type { ProjectTree } from '../tree';
import { joinPath, type Pkg } from './packages';

type NodeMajor = (typeof NODE_VERSIONS)[number];
const SUPPORTED = NODE_VERSIONS.map(Number); // [16, 18, 20, 22]

export type NodeVersionResult = {
  version: NodeMajor;
  source: 'nvmrc' | 'engines' | 'lockfile_age' | 'default';
  requested?: string;
};

const LTS_CODENAMES: Record<string, number> = {
  argon: 4,
  boron: 6,
  carbon: 8,
  dubnium: 10,
  erbium: 12,
  fermium: 14,
  gallium: 16,
  hydrogen: 18,
  iron: 20,
  jod: 22,
  krypton: 24,
};

/** Nearest supported major: older projects get 16, newer ones 22. */
const clamp = (major: number): NodeMajor => {
  const best = SUPPORTED.filter((v) => v <= major).pop() ?? SUPPORTED[0]!;
  return String(major > SUPPORTED.at(-1)! ? SUPPORTED.at(-1)! : best) as NodeMajor;
};

/** `.nvmrc` / `.node-version`: "18", "v18.17.0", "lts/hydrogen", "lts/*", "node". */
export function parseNvmrc(text: string): number | null {
  const v = text.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!v) return null;
  if (v === 'node' || v === 'lts/*' || v === 'latest' || v === 'stable') return SUPPORTED.at(-1)!;
  const lts = v.match(/^lts\/(\w+)/);
  if (lts) return LTS_CODENAMES[lts[1]!] ?? null;
  const m = v.match(/^v?(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * Picks the major a project was most likely built with. A lockfile's age matters because
 * old dependencies (e.g. node-sass) often break on newer Node.
 */
export function ageHint(opts: { commitDate?: Date; lockfileVersion?: number }): number | null {
  if (opts.commitDate) {
    const t = opts.commitDate.getTime();
    if (t < Date.UTC(2022, 3, 1)) return 16;
    if (t < Date.UTC(2023, 9, 1)) return 18;
    if (t < Date.UTC(2025, 3, 1)) return 20;
    return 22;
  }
  if (opts.lockfileVersion === 1) return 16;
  if (opts.lockfileVersion === 2) return 18;
  if (opts.lockfileVersion === 3) return 20;
  return null;
}

/** Supported majors allowed by an `engines.node` range, or null if the range is unusable. */
export function majorsForRange(range: string): number[] | null {
  if (!semver.validRange(range)) return null;
  return SUPPORTED.filter((m) => semver.intersects(range, `${m}.x`));
}

async function lockfileVersion(tree: ProjectTree, lockfile?: string) {
  if (!lockfile?.endsWith('package-lock.json')) return undefined;
  const m = ((await tree.read(lockfile)) ?? '')
    .slice(0, 2000)
    .match(/"lockfileVersion"\s*:\s*(\d)/);
  return m ? Number(m[1]) : undefined;
}

/** Order: .nvmrc / .node-version, then engines.node, then lockfile or commit age, then 20. */
export async function detectNodeVersion(
  tree: ProjectTree,
  opts: { dirs: string[]; pkgs: Pkg[]; lockfile?: string; commitDate?: Date; notes: string[] },
): Promise<NodeVersionResult> {
  const hint = ageHint({
    commitDate: opts.commitDate,
    lockfileVersion: await lockfileVersion(tree, opts.lockfile),
  });

  for (const dir of [...opts.dirs, '.']) {
    for (const file of ['.nvmrc', '.node-version']) {
      const text = await tree.read(joinPath(dir, file));
      const major = text ? parseNvmrc(text) : null;
      if (major) {
        const version = clamp(major);
        if (String(major) !== version) {
          opts.notes.push(
            `Project asks for Node ${major}; using Node ${version}, the nearest supported`,
          );
        }
        return { version, source: 'nvmrc', requested: text!.trim() };
      }
    }
  }

  for (const dir of opts.dirs) {
    const range = opts.pkgs.find((p) => p.dir === dir)?.json.engines?.node;
    if (!range) continue;
    const majors = majorsForRange(range);
    if (majors === null) continue;
    if (majors.length === 0) {
      const min = semver.minVersion(range)?.major;
      const version = clamp(min ?? 20);
      opts.notes.push(
        `engines.node "${range}" matches no supported Node version; using Node ${version}`,
      );
      return { version, source: 'engines', requested: range };
    }
    // Open-ended ranges (">=14") say little; prefer the age hint when it fits the range.
    const openEnded = semver.intersects(range, '>=99.0.0');
    const pick = openEnded && hint && majors.includes(hint) ? hint : majors.at(-1)!;
    return { version: String(pick) as NodeMajor, source: 'engines', requested: range };
  }

  if (hint) return { version: clamp(hint), source: 'lockfile_age' };
  return { version: '20', source: 'default' };
}
