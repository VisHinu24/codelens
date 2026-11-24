/**
 * Model routing (PRD): a small model for bulk work (file summaries, request generation), a large
 * one for architecture, review and viva. Which provider and models is config, not code.
 */
import { z } from 'zod';
import type { ProviderName } from './types';

export const AI_TASKS = [
  'file_summary',
  'request_generation',
  'architecture',
  'feature_map',
  'quality_review',
  'viva',
] as const;
export type AiTask = (typeof AI_TASKS)[number];

export type ModelTier = 'small' | 'large';

export const TASK_TIER: Readonly<Record<AiTask, ModelTier>> = {
  file_summary: 'small',
  request_generation: 'small',
  architecture: 'large',
  feature_map: 'large',
  quality_review: 'large',
  viva: 'large',
};

/**
 * Defaults per provider. Groq's free tier allows 8,000 tokens a minute (input + output), so a
 * call takes at most 4,500 input tokens and leaves room for the answer.
 */
export const PROVIDER_DEFAULTS: Record<
  Exclude<ProviderName, 'fake'>,
  { models: Record<ModelTier, string>; maxInputPerCall: number }
> = {
  groq: {
    models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
    maxInputPerCall: 4_500,
  },
  anthropic: {
    models: { small: 'claude-haiku-5-5', large: 'claude-opus-5-5' },
    maxInputPerCall: 100_000,
  },
};

/** PRD: at most 400k input tokens per evaluation. */
export const DEFAULT_RUN_INPUT_BUDGET = 400_000;

const emptyAsUndefined = (v: unknown) => (v === '' ? undefined : v);
const optionalString = z.preprocess(emptyAsUndefined, z.string().min(1).optional());
const optionalInt = z.preprocess(emptyAsUndefined, z.coerce.number().int().positive().optional());

export const AiEnvSchema = z.object({
  /** `none` turns the AI stages off (they are skipped with a reason). */
  AI_PROVIDER: z.preprocess(emptyAsUndefined, z.enum(['groq', 'anthropic', 'none']).optional()),
  AI_SMALL_MODEL: optionalString,
  AI_LARGE_MODEL: optionalString,
  AI_RUN_INPUT_BUDGET: optionalInt,
  AI_MAX_INPUT_PER_CALL: optionalInt,
  GROQ_API_KEY: optionalString,
  ANTHROPIC_API_KEY: optionalString,
  /**
   * `confirmed` once the provider's zero-data-retention terms are in place for this account.
   * Production sends no student code or answers to an AI provider without it.
   */
  AI_ZERO_DATA_RETENTION: z.preprocess(emptyAsUndefined, z.enum(['confirmed']).optional()),
  NODE_ENV: optionalString,
});

export type AiConfig =
  | { provider: 'none'; reason: string }
  | {
      provider: Exclude<ProviderName, 'fake'>;
      models: Record<ModelTier, string>;
      runInputBudget: number;
      maxInputPerCall: number;
      apiKey?: string;
    };

/** Reads the AI settings. Without `AI_PROVIDER`, Groq is used when its key is set. */
export function aiConfigFromEnv(env: Record<string, string | undefined>): AiConfig {
  const e = AiEnvSchema.parse(env);
  const provider = e.AI_PROVIDER ?? (e.GROQ_API_KEY ? 'groq' : 'none');
  if (provider === 'none')
    return { provider, reason: 'No AI provider configured (set GROQ_API_KEY or AI_PROVIDER)' };
  if (provider === 'groq' && !e.GROQ_API_KEY)
    throw new Error('AI_PROVIDER=groq needs GROQ_API_KEY');
  if (e.NODE_ENV === 'production' && e.AI_ZERO_DATA_RETENTION !== 'confirmed')
    return {
      provider: 'none',
      reason:
        "AI is off: the provider's zero-data-retention terms aren't confirmed (AI_ZERO_DATA_RETENTION=confirmed)",
    };
  const d = PROVIDER_DEFAULTS[provider];
  return {
    provider,
    models: {
      small: e.AI_SMALL_MODEL ?? d.models.small,
      large: e.AI_LARGE_MODEL ?? d.models.large,
    },
    runInputBudget: e.AI_RUN_INPUT_BUDGET ?? DEFAULT_RUN_INPUT_BUDGET,
    maxInputPerCall: e.AI_MAX_INPUT_PER_CALL ?? d.maxInputPerCall,
    ...(provider === 'groq'
      ? { apiKey: e.GROQ_API_KEY }
      : e.ANTHROPIC_API_KEY
        ? { apiKey: e.ANTHROPIC_API_KEY }
        : {}),
  };
}

export const modelFor = (models: Record<ModelTier, string>, task: AiTask) =>
  models[TASK_TIER[task]];
