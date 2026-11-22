/**
 * One evaluation's AI session: routes each prompt to its model, serves repeats from the
 * commit-keyed cache, enforces the token budget and records every call in the ledger.
 */
import { createAnthropicProvider } from './providers/anthropic';
import { createGroqProvider } from './providers/groq';
import { estimateTokens, AiBudgetError, createLedger } from './budget';
import { cacheKey, memoryCache, type LlmCache } from './cache';
import type { Prompt } from './prompts';
import { modelFor, type AiConfig, type ModelTier } from './routing';
import type { LlmProvider, LlmUsage } from './types';

export type AiRunOptions = {
  provider: LlmProvider;
  models: Record<ModelTier, string>;
  /** Commit SHA (or upload content hash): the cache key's first part. */
  commit: string;
  cache?: LlmCache;
  runInputBudget: number;
  maxInputPerCall: number;
};

export type AiReply = {
  text: string;
  model: string;
  usage: LlmUsage;
  stop: string;
  cached: boolean;
};

export function createAiRun(opts: AiRunOptions) {
  const cache = opts.cache ?? memoryCache();
  const ledger = createLedger(opts.runInputBudget);

  async function ask(prompt: Prompt, input: string): Promise<AiReply> {
    const model = modelFor(opts.models, prompt.task);
    const estimate = estimateTokens(prompt.system) + estimateTokens(input);
    if (estimate > opts.maxInputPerCall)
      throw new AiBudgetError(
        `${prompt.id}: about ${estimate} input tokens, over the ${opts.maxInputPerCall} per-call limit`,
      );
    const key = cacheKey({
      commit: opts.commit,
      provider: opts.provider.name,
      model,
      promptHash: prompt.hash,
      input,
    });
    const base = { task: prompt.task, promptId: prompt.id, provider: opts.provider.name };

    const hit = await cache.get(key);
    if (hit) {
      ledger.record({ ...base, ...hit, cached: true, ms: 0 });
      return { ...hit, cached: true };
    }

    ledger.check(estimate);
    const res = await opts.provider.complete({
      model,
      system: prompt.system,
      prompt: input,
      maxOutputTokens: prompt.maxOutputTokens,
      json: prompt.json,
      ...(prompt.effort ? { effort: prompt.effort } : {}),
    });
    ledger.record({
      ...base,
      model: res.model,
      usage: res.usage,
      stop: res.stop,
      ms: res.ms,
      cached: false,
    });
    const reply = { text: res.text, model: res.model, usage: res.usage, stop: res.stop };
    // Only complete answers are reused; a cut-off or refused one is retried next time.
    if (res.stop === 'end') await cache.set(key, reply);
    return { ...reply, cached: false };
  }

  return { ask, usage: ledger.summary, ledger };
}
export type AiRun = ReturnType<typeof createAiRun>;

/** The provider a config names (not the fake one, which tests build themselves). */
export function providerFromConfig(config: Exclude<AiConfig, { provider: 'none' }>): LlmProvider {
  return config.provider === 'groq'
    ? createGroqProvider({ apiKey: config.apiKey! })
    : createAnthropicProvider(config.apiKey ? { apiKey: config.apiKey } : {});
}
