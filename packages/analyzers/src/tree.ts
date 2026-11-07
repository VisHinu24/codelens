import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { IngestError } from './ingest/errors';

/** PRD M1 limits. Ignored folders (see below) don't count towards them. */
export type Limits = { maxFiles: number; maxBytes: number };
export const LIMITS: Limits = { maxFiles: 20_000, maxBytes: 200 * 1024 * 1024 };

/** Never read or counted. Students often commit node_modules; it's recorded, not analysed. */
export const IGNORED_DIRS = new Set(['node_modules', '.git', '__MACOSX']);

export const isIgnoredPath = (path: string) => path.split('/').some((seg) => IGNORED_DIRS.has(seg));

/** Read-only view of a project's files. Paths are POSIX and relative to the project root. */
export interface ProjectTree {
  readonly files: readonly string[];
  readonly totalBytes: number;
  /** Ignored folders that were present (e.g. `node_modules`). */
  readonly ignoredDirs: readonly string[];
  has(path: string): boolean;
  /** File contents, or null if missing. Only files listed in `files` can be read. */
  read(path: string): Promise<string | null>;
}

const MAX_READ_BYTES = 5 * 1024 * 1024;

/**
 * Walks a directory without following symlinks, skipping ignored folders,
 * and throws once the PRD size or file-count limit is crossed.
 */
export async function loadTree(root: string, limits = LIMITS): Promise<ProjectTree> {
  const files: string[] = [];
  const ignored = new Set<string>();
  let totalBytes = 0;

  async function walk(rel: string) {
    const entries = await readdir(join(root, rel), { withFileTypes: true });
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue; // never follow links out of the project
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          ignored.add(entry.name);
          continue;
        }
        await walk(path);
      } else if (entry.isFile()) {
        files.push(path);
        if (files.length > limits.maxFiles) {
          throw new IngestError(
            'too_many_files',
            `Project has more than ${limits.maxFiles.toLocaleString('en-US')} files (excluding node_modules). The limit is ${limits.maxFiles.toLocaleString('en-US')}.`,
          );
        }
        totalBytes += (await lstat(join(root, path))).size;
        if (totalBytes > limits.maxBytes) {
          throw new IngestError(
            'too_large',
            `Project is larger than ${limits.maxBytes / 1024 / 1024} MB (excluding node_modules).`,
          );
        }
      }
    }
  }
  await walk('');
  files.sort();

  const fileSet = new Set(files);
  return {
    files,
    totalBytes,
    ignoredDirs: [...ignored].sort(),
    has: (path) => fileSet.has(path),
    async read(path) {
      if (!fileSet.has(path)) return null;
      const abs = join(root, ...path.split('/'));
      if ((await lstat(abs)).size > MAX_READ_BYTES) return null;
      return readFile(abs, 'utf8');
    },
  };
}

/** In-memory tree for tests and tools. */
export function memoryTree(contents: Record<string, string>): ProjectTree {
  const files = Object.keys(contents)
    .map((p) => posix.normalize(p))
    .sort();
  const ignored = new Set<string>();
  for (const f of files)
    for (const seg of f.split('/')) if (IGNORED_DIRS.has(seg)) ignored.add(seg);
  const visible = files.filter((f) => !isIgnoredPath(f));
  const set = new Set(visible);
  return {
    files: visible,
    totalBytes: visible.reduce((n, f) => n + Buffer.byteLength(contents[f] ?? ''), 0),
    ignoredDirs: [...ignored].sort(),
    has: (p) => set.has(p),
    read: async (p) => (set.has(p) ? (contents[p] ?? null) : null),
  };
}
