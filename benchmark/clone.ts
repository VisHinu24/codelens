/** Shared by the benchmark scripts: cached, hardened clones of labelled repos. */
import { cloneRepo } from '@codelens/analyzers';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BenchmarkRepo } from './schema';

export const benchDir = dirname(fileURLToPath(import.meta.url));

/** Clones a repo into benchmark/workdir/<id>/src (once; reused while the pinned commit matches). */
export async function materialize(repo: BenchmarkRepo) {
  const dir = join(benchDir, 'workdir', repo.id);
  const src = join(dir, 'src');
  const metaPath = join(dir, 'meta.json');
  const want = repo.commit ?? 'HEAD';
  if (existsSync(metaPath)) {
    const meta = JSON.parse(await readFile(metaPath, 'utf8'));
    if (meta.url === repo.repoUrl && meta.want === want)
      return { src, commitSha: meta.commitSha as string };
  }
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const res = await cloneRepo({
    url: repo.repoUrl,
    dest: src,
    commitSha: repo.commit,
    depth: repo.commit ? undefined : 1,
  });
  await writeFile(metaPath, JSON.stringify({ url: repo.repoUrl, want, commitSha: res.commitSha }));
  return { src, commitSha: res.commitSha };
}

/** Runs `fn` over `items` with at most `size` in flight. */
export async function pool<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}
