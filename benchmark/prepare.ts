/** Steps every sandbox benchmark repeats per repo: fetch, detect + analyse, install. */
import { analyzeProject, detectProject, loadTree } from '@codelens/analyzers';
import type { SandboxConfig } from '@codelens/sandbox';
import { runInstall } from '@codelens/setup';
import { materialize } from './clone';
import type { BenchmarkRepo } from './schema';

/** The repo at its pinned commit, with the manifest the pipeline would build (no ESLint/audit). */
export async function analyzeRepo(repo: BenchmarkRepo, opts: { analyze?: boolean } = {}) {
  const { src, commitSha } = await materialize(repo);
  const tree = await loadTree(src);
  const detected = await detectProject(tree, {
    source: { type: 'url', repoUrl: repo.repoUrl, commitSha },
  });
  const manifest =
    opts.analyze === false
      ? detected
      : (await analyzeProject(tree, detected, { projectDir: src, eslint: false, audit: false }))
          .manifest;
  return { src, tree, manifest };
}

/** Installs an analysed repo into `volumeName`, as the setup stage does. */
export const installRepo = (
  project: Awaited<ReturnType<typeof analyzeRepo>>,
  opts: { config: SandboxConfig; evaluationId: string; volumeName: string },
) =>
  runInstall({
    evaluationId: opts.evaluationId,
    manifest: project.manifest,
    projectDir: project.src,
    files: new Set(project.tree.files),
    config: opts.config,
    volumeName: opts.volumeName,
  });
