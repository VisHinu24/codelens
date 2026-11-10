/**
 * Claude via the official SDK, the PRD's production provider. Current Claude models take no
 * temperature (sampling settings are rejected), so determinism comes from fixed prompts and the
 * commit-keyed cache. Server-side fallbacks are on: a declined request is re-run on a fallback
 * model inside the same call instead of failing the stage.
 */
import Anthropic from '@anthropic-ai/sdk';
import { LlmError, type LlmProvider, type LlmResponse } from '../types';

export type AnthropicOptions = {
  /** Omit to let the SDK resolve credentials (ANTHROPIC_API_KEY, `ant auth login` profile, ...). */
  apiKey?: string;
  maxRetries?: number;
  fetch?: typeof fetch;
};

const STOP: Record<string, string> = { end_turn: 'end', max_tokens: 'length', refusal: 'refusal' };

export function createAnthropicProvider(opts: AnthropicOptions = {}): LlmProvider {
  const client = new Anthropic({
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    maxRetries: opts.maxRetries ?? 5,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  return {
    name: 'anthropic',
    async complete(req): Promise<LlmResponse> {
      const t0 = Date.now();
      try {
        const res = await client.beta.messages.create({
          model: req.model,
          max_tokens: req.maxOutputTokens,
          system: req.system,
          messages: [{ role: 'user', content: req.prompt }],
          ...(req.effort ? { output_config: { effort: req.effort } } : {}),
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        });
        const text = res.content
          .map((b) => (b.type === 'text' ? b.text : ''))
          .join('')
          .trim();
        const u = res.usage;
        return {
          text,
          model: res.model,
          usage: {
            inputTokens:
              u.input_tokens +
              (u.cache_creation_input_tokens ?? 0) +
              (u.cache_read_input_tokens ?? 0),
            outputTokens: u.output_tokens,
          },
          stop: STOP[res.stop_reason ?? ''] ?? res.stop_reason ?? 'unknown',
          ms: Date.now() - t0,
        };
      } catch (err) {
        if (err instanceof Anthropic.APIError)
          throw new LlmError(`Claude ${err.status}: ${err.message}`, 'anthropic', err.status);
        throw new LlmError(`Claude request failed: ${err}`, 'anthropic');
      }
    },
  };
}
