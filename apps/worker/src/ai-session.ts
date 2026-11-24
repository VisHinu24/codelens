/** Shared by the AI stages (M6 understanding, M7 review): source text, static outputs, AI session. */
import {
  createAiRun,
  providerFromConfig,
  storageCache,
  type AiConfig,
  type AiRun,
} from '@codelens/ai';
import { aiCachePrefix, type ProjectManifest } from '@codelens/shared';
import type { FunctionInfo } from '@codelens/understanding';
import { createHash } from 'node:crypto';
import type { StageContext } from './pipeline';

const SOURCE = /\.(c|m)?(j|t)sx?$/;

export async function readOptional<T>(ctx: StageContext, key: string): Promise<T | null> {
  return (await ctx.storage.exists(key)) ? ctx.storage.getJson<T>(key) : null;
}

/**
 * Line counts of every file (for the evidence validator), the text of source files, and a hash
 * of all contents: the AI cache key when there is no commit (zip uploads).
 */
export async function readSources(tree: {
  files: readonly string[];
  read(f: string): Promise<string | null>;
}) {
  const lineCounts = new Map<string, number>();
  const texts = new Map<string, string>();
  const hash = createHash('sha256');
  for (const file of tree.files) {
    const text = await tree.read(file);
    if (text === null) continue;
    lineCounts.set(file, text.length === 0 ? 0 : text.split('\n').length);
    if (SOURCE.test(file)) texts.set(file, text);
    hash.update(file).update('\u0000').update(text).update('\u0000');
  }
  return { lineCounts, texts, contentHash: hash.digest('hex').slice(0, 40) };
}

/** Static analysis outputs the AI stages read. */
export async function readStaticOutputs(ctx: StageContext) {
  return {
    importGraph:
      (await readOptional<Record<string, string[]>>(
        ctx,
        ctx.keys.staticFile('import-graph.json'),
      )) ?? {},
    functions: (await readOptional<FunctionInfo[]>(ctx, ctx.keys.astIndex('functions.json'))) ?? [],
  };
}

export type AiSession = { run: AiRun; maxInputPerCall: number } | { off: string };

/** This evaluation's AI session (routing, commit-keyed cache in object storage, budget), or why there is none. */
export function aiSession(
  ctx: StageContext,
  ai: AiConfig,
  manifest: ProjectManifest,
  contentHash: string,
): AiSession {
  if (ai.provider === 'none') return { off: ai.reason };
  if (ctx.aiBlocked) return { off: ctx.aiBlocked };
  return {
    run: createAiRun({
      provider: providerFromConfig(ai),
      models: ai.models,
      commit: manifest.source.commitSha ?? `zip-${contentHash}`,
      cache: storageCache(ctx.storage, aiCachePrefix(ctx.orgId)),
      runInputBudget: ai.runInputBudget,
      maxInputPerCall: ai.maxInputPerCall,
    }),
    maxInputPerCall: ai.maxInputPerCall,
  };
}

export const usageOf = (s: AiSession) => ('run' in s ? s.run.usage() : null);
