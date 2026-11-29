/**
 * M1 ingest stage: fetch the project (clone or unzip) into a per-evaluation work folder,
 * enforce the size limits, detect the stack, and save the ProjectManifest to S3.
 *
 * Nothing from the project is executed here; it only reads files. Running code
 * happens later, inside the sandbox.
 */
import { collectGitSignals, detectProject, loadTree } from '@codelens/analyzers';
import { UNSUPPORTED_STACK_REASON } from '@codelens/shared';
import type { StageHandler } from './pipeline';
import { fetchSource } from './source';

export { evaluationWorkDir } from './source';

export function createIngestStage(opts: { workRoot: string }): StageHandler {
  return async (ctx) => {
    const fetched = await fetchSource(ctx, opts.workRoot);
    if (fetched.source.type === 'url' && fetched.source.commitSha) {
      await ctx.saveSourceCommit(fetched.source.commitSha);
    }
    const notes: string[] = [];
    if (fetched.skippedPaths.length) {
      notes.push(
        `${fetched.skippedPaths.length} file(s) skipped because their names aren't valid on this OS: ${fetched.skippedPaths.slice(0, 5).join(', ')}`,
      );
    }
    const git = fetched.repoDir
      ? await collectGitSignals(fetched.repoDir).catch((err) => {
          ctx.log.warn({ err }, 'could not collect git signals');
          return undefined;
        })
      : undefined;

    const tree = await loadTree(fetched.projectDir);
    const manifest = await detectProject(tree, {
      source: fetched.source,
      git,
      commitDate: fetched.commitDate,
      ignoredDirs: fetched.ignoredDirs,
      notes,
    });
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
        : `${UNSUPPORTED_STACK_REASON}${manifest.unsupportedReasons.join('; ')}`,
    };
  };
}
