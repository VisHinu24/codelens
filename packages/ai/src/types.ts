/** What every LLM provider takes and returns. Providers are swappable behind `LlmProvider`. */

export const PROVIDER_NAMES = ['groq', 'anthropic', 'fake'] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export type LlmRequest = {
  model: string;
  system: string;
  prompt: string;
  /** Cap on generated tokens (reasoning tokens included). */
  maxOutputTokens: number;
  /** Ask for a JSON object back (the prompt must say which shape). */
  json?: boolean;
  /** How hard the model thinks. Reasoning tokens count as output (and against rate limits). */
  effort?: 'low' | 'medium' | 'high';
};

export type LlmUsage = { inputTokens: number; outputTokens: number };

export type LlmResponse = {
  text: string;
  model: string;
  usage: LlmUsage;
  /** Why generation stopped: `end`, `length` (hit maxOutputTokens), `refusal` or the raw value. */
  stop: string;
  ms: number;
};

export interface LlmProvider {
  readonly name: ProviderName;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

/** A provider call that failed for good (after retries), or a reply we can't use. */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly provider: ProviderName,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}
