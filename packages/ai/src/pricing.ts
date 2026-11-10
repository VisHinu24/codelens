/**
 * List prices in USD per million tokens, used to track cost per run. On Groq's free tier the
 * bill is $0, but the list price shows what the same run would cost on a paid plan.
 * Sources: Groq models page via third-party trackers (2026-11), Anthropic's model table (2026-11-03).
 */
export const PRICES: Readonly<Record<string, { input: number; output: number }>> = {
  'openai/gpt-oss-120b': { input: 0.15, output: 0.6 },
  'openai/gpt-oss-20b': { input: 0.075, output: 0.3 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-fable-5-2': { input: 8, output: 40 },
};

/** Cost of one call, or null when the model has no known price. */
export function costUsd(model: string, usage: { inputTokens: number; outputTokens: number }) {
  const p = PRICES[model];
  if (!p) return null;
  return (usage.inputTokens * p.input + usage.outputTokens * p.output) / 1_000_000;
}
