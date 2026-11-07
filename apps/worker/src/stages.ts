/**
 * Stub stage handlers. Each writes a small JSON result to object storage so the
 * whole pipeline (queue → stage → Postgres → S3) runs end to end. Later phases
 * replace them one by one with the real modules (M1 ingest, M2 static analysis, ...).
 */
import { STAGES, type StageName } from '@codelens/shared';
import type { StageHandler, StageHandlers } from './pipeline';

const stub =
  (stage: StageName): StageHandler =>
  async (ctx) => {
    if (stage === 'ingest' && ctx.submission.source === 'zip') {
      const key = ctx.submission.zipKey;
      if (!key || !(await ctx.storage.exists(key))) {
        throw new Error('Uploaded zip is missing from storage');
      }
    }

    // Viva needs the AI layer (Phase 12); showing it as skipped exercises partial reports.
    if (stage === 'viva') {
      return { status: 'skipped', reason: 'Viva questions are not generated yet (stub stage)' };
    }

    // Deterministic key and content, so re-running the stage just overwrites the same object.
    const key = await ctx.storage.putJson(ctx.keys.stageResult(stage), {
      stage,
      stub: true,
      evaluationId: ctx.evaluationId,
      source: ctx.submission.source,
      repoUrl: ctx.submission.repoUrl,
    });
    return { status: 'completed', artefacts: { result: key } };
  };

export const stubHandlers = Object.fromEntries(
  STAGES.map((stage) => [stage, stub(stage)]),
) as StageHandlers;
