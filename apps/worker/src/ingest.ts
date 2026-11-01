/**
 * M1 ingest stage: fetch the project (clone or unzip) into a per-evaluation work folder,
 * enforce the size limits, detect the stack, and save the ProjectManifest to S3.
 *
 * Nothing from the project is executed here; it only reads files. Running code
 * happens later, inside the sandbox.
 */
import {
  cloneRepo,
  collectGitSignals,
  detectProject,
  extractZip,
  IngestError,
  loadTree,
} from '@codelens/analyzers';
import type { ProjectManifest } from '@codelens/shared';
import { UnrecoverableError } from 'bullmq';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { StageHandler } from './pipeline';

export const evaluationWorkDir = (workRoot: string, evaluationId: string) =>
  join(workRoot, evaluationId);

export function createIngestStage(opts: { workRoot: string }): StageHandler {
  return async (ctx) => {
    const workDir = evaluationWorkDir(opts.workRoot, ctx.evaluationId);
    // Start clean every attempt so a half-finished clone never leaks into a retry.
    await rm(workDir, { recursive: true, force: true });
    await mkdir(workDir, { recursive: true });
    const srcDir = join(workDir, 'src');
    const { submission } = ctx;

    try {
      let projectDir = srcDir;
      let source: ProjectManifest['source'];
      let commitDate: Date | undefined;
      let git: ProjectManifest['git'];
      let ignoredDirs: string[] = [];
      const notes: string[] = [];

      if (submission.source === 'url') {
        if (!submission.repoUrl) throw new UnrecoverableError('Submission has no repository URL');
        const res = await cloneRepo({
          url: submission.repoUrl,
          dest: srcDir,
          branch: submission.branch ?? undefined,
          commitSha: submission.commitSha ?? undefined,
        });
        source = {
          type: 'url',
          repoUrl: submission.repoUrl,
          branch: submission.branch ?? undefined,
          commitSha: res.commitSha,
        };
        commitDate = res.commitDate;
        ignoredDirs = res.ignoredDirs;
        if (res.skippedPaths.length) {
          notes.push(
            `${res.skippedPaths.length} file(s) skipped because their names aren't valid on this OS: ${res.skippedPaths.slice(0, 5).join(', ')}`,
          );
        }
        git = await collectGitSignals(srcDir).catch((err) => {
          ctx.log.warn({ err }, 'could not collect git signals');
          return undefined;
        });
        ctx.log.info({ commitSha: res.commitSha }, 'repository cloned');
      } else {
        if (!submission.zipKey) throw new UnrecoverableError('Submission has no uploaded zip');
        const zipPath = join(workDir, 'upload.zip');
        await ctx.storage.download(submission.zipKey, zipPath);
        const res = await extractZip(zipPath, srcDir);
        await rm(zipPath, { force: true });
        projectDir = res.projectDir;
        ignoredDirs = res.ignoredDirs;
        source = { type: 'zip' };
        ctx.log.info({ files: res.fileCount, bytes: res.totalBytes }, 'zip extracted');
      }

      const tree = await loadTree(projectDir);
      const manifest = await detectProject(tree, { source, git, commitDate, ignoredDirs, notes });
      const key = await ctx.storage.putJson(ctx.keys.manifest, manifest);
      ctx.log.info(
        {
          supported: manifest.supported,
          layout: manifest.layout,
          packageManager: manifest.packageManager.name,
          node: manifest.node.version,
        },
        'project detected',
      );

      return {
        status: 'completed',
        artefacts: { manifest: key },
        stopPipeline: manifest.supported
          ? undefined
          : `Project is not supported in V1: ${manifest.unsupportedReasons.join('; ')}`,
      };
    } catch (err) {
      // Problems with the submission itself won't fix themselves on retry.
      if (err instanceof IngestError) throw new UnrecoverableError(err.message);
      throw err;
    }
  };
}
