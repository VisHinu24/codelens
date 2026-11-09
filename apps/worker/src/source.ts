/**
 * Fetches a submission's files into its work folder, and fetches them again later
 * if the folder is gone (e.g. a retry on another worker). URL submissions are
 * re-cloned at the exact commit ingest recorded, so every stage sees the same code.
 */
import { cloneRepo, extractZip, IngestError, loadTree } from '@codelens/analyzers';
import { ProjectManifestSchema, type ProjectManifest } from '@codelens/shared';
import { UnrecoverableError } from 'bullmq';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { StageContext } from './pipeline';

export const evaluationWorkDir = (workRoot: string, evaluationId: string) =>
  join(workRoot, evaluationId);

const MARKER = '.codelens-source.json';

export type FetchedSource = {
  projectDir: string;
  source: ProjectManifest['source'];
  commitDate?: Date;
  ignoredDirs: string[];
  skippedPaths: string[];
  /** Folder holding the git checkout (for history signals), when cloned. */
  repoDir?: string;
};

/** Fresh fetch into `{workRoot}/{evaluationId}/src`. `commitSha` pins the checkout. */
export async function fetchSource(
  ctx: StageContext,
  workRoot: string,
  commitSha?: string,
): Promise<FetchedSource> {
  const workDir = evaluationWorkDir(workRoot, ctx.evaluationId);
  // Start clean every time so a half-finished fetch never leaks into a retry.
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  const srcDir = join(workDir, 'src');
  const { submission } = ctx;

  try {
    let result: FetchedSource;
    if (submission.source === 'url') {
      if (!submission.repoUrl) throw new UnrecoverableError('Submission has no repository URL');
      const res = await cloneRepo({
        url: submission.repoUrl,
        dest: srcDir,
        branch: submission.branch ?? undefined,
        commitSha: commitSha ?? submission.commitSha ?? undefined,
      });
      result = {
        projectDir: srcDir,
        repoDir: srcDir,
        source: {
          type: 'url',
          repoUrl: submission.repoUrl,
          branch: submission.branch ?? undefined,
          commitSha: res.commitSha,
        },
        commitDate: res.commitDate,
        ignoredDirs: res.ignoredDirs,
        skippedPaths: res.skippedPaths,
      };
    } else {
      if (!submission.zipKey) throw new UnrecoverableError('Submission has no uploaded zip');
      const zipPath = join(workDir, 'upload.zip');
      await ctx.storage.download(submission.zipKey, zipPath);
      const res = await extractZip(zipPath, srcDir);
      await rm(zipPath, { force: true });
      result = {
        projectDir: res.projectDir,
        source: { type: 'zip' },
        ignoredDirs: res.ignoredDirs,
        skippedPaths: [],
      };
    }
    await writeFile(
      join(workDir, MARKER),
      JSON.stringify({ projectDir: relative(workDir, result.projectDir), source: result.source }),
    );
    return result;
  } catch (err) {
    // Problems with the submission itself won't fix themselves on retry.
    if (err instanceof IngestError) throw new UnrecoverableError(err.message);
    throw err;
  }
}

/** The project folder for a later stage: reuse the work folder, or fetch it again. */
export async function ensureSource(
  ctx: StageContext,
  workRoot: string,
  manifest: ProjectManifest,
): Promise<string> {
  const workDir = evaluationWorkDir(workRoot, ctx.evaluationId);
  const marker = join(workDir, MARKER);
  if (existsSync(marker)) {
    const saved = JSON.parse(await readFile(marker, 'utf8')) as { projectDir: string };
    const dir = join(workDir, saved.projectDir);
    if (existsSync(dir)) return dir;
  }
  ctx.log.info('work folder missing; fetching the source again');
  const fetched = await fetchSource(ctx, workRoot, manifest.source.commitSha);
  return fetched.projectDir;
}

/** What most stages start with: the manifest from ingest, the project folder and its file tree. */
export async function loadProject(
  ctx: StageContext,
  workRoot: string,
  /** Already read by the caller; read from storage otherwise. */
  known?: ProjectManifest,
) {
  const manifest =
    known ?? ProjectManifestSchema.parse(await ctx.storage.getJson(ctx.keys.manifest));
  const projectDir = await ensureSource(ctx, workRoot, manifest);
  const tree = await loadTree(projectDir);
  return { manifest, projectDir, tree };
}

/** Drops a step's log (stored as its own object) before the step goes into a summary. */
export const withoutLog = <T extends { log: string }>({ log: _log, ...rest }: T) => rest;
