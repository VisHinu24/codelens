/**
 * API test stage (M5). The requests themselves ran inside the runtime stage's sandbox, against
 * the backend it left running (no second boot); this stage turns the stored results and
 * traces into findings. When the runtime stage produced no API results (no backend, install
 * failed, the backend never came up), every route is still listed as not executed, with the
 * reason, so each extracted route always has a result.
 */
import {
  apiFindings,
  apiNotExecuted,
  type ApiResult,
  type ApiTrace,
  type RunResult,
} from '@codelens/runtime';
import { ProjectManifestSchema } from '@codelens/shared';
import type { StageHandler } from './pipeline';
import { loadProject } from './source';

export function createApiTestStage(opts: { workRoot: string }): StageHandler {
  return async (ctx) => {
    const manifest = ProjectManifestSchema.parse(await ctx.storage.getJson(ctx.keys.manifest));
    if (!manifest.routes.length)
      return { status: 'skipped', reason: 'No Express routes were found in the project.' };

    const resultKey = ctx.keys.apiFile('result.json');
    let api: ApiResult;
    if (await ctx.storage.exists(resultKey)) {
      const stored = await ctx.storage.getJson<Omit<ApiResult, 'traces'>>(resultKey);
      const text = (await ctx.storage.exists(ctx.keys.apiTraces))
        ? await ctx.storage.getText(ctx.keys.apiTraces)
        : '';
      const traces = text
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as ApiTrace);
      api = { ...stored, traces };
    } else {
      // Nothing ran: list every route as not executed, with the runtime stage's reason.
      let reason = 'The runtime stage did not run the backend.';
      const runKey = ctx.keys.runtimeFile('run.json');
      if (await ctx.storage.exists(runKey)) {
        const run = await ctx.storage.getJson<Pick<RunResult, 'causes'>>(runKey);
        const cause = run.causes.find((c) => c.part !== 'frontend');
        if (cause) reason = `Backend not running: ${cause.detail}`;
      }
      const { tree } = await loadProject(ctx, opts.workRoot, manifest);
      api = await apiNotExecuted(manifest, (f) => tree.read(f), reason);
      await ctx.storage.putJson(resultKey, { ...api, traces: undefined });
    }

    const { findings, evidence } = apiFindings(api, manifest, {
      traces: ctx.keys.apiTraces,
      result: resultKey,
    });
    await ctx.saveFindings('M5', findings);
    const evidenceKey = await ctx.storage.putJson(ctx.keys.apiFile('evidence.json'), evidence);
    ctx.log.info({ ...api.summary, executed: api.executed }, 'api tests summarised');
    return {
      status: 'completed',
      artefacts: {
        result: resultKey,
        evidence: evidenceKey,
        ...(api.traces.length ? { traces: ctx.keys.apiTraces } : {}),
      },
    };
  };
}
