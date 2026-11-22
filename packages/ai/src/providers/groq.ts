/**
 * Groq (OpenAI-compatible chat completions). Temperature 0 and a fixed seed, so the same
 * prompt gives the same answer as far as the provider allows.
 *
 * The free tier is tight (gpt-oss-120b: 8,000 tokens per minute, 1,000 requests per day), so a
 * 429 waits for the time Groq asks for (`retry-after` / `x-ratelimit-reset-tokens`) and retries.
 */
import { LlmError, type LlmProvider, type LlmRequest, type LlmResponse } from '../types';
import { isRetryableStatus, parseWait, retryDelay, sleep } from './retry';

export type GroqOptions = {
  apiKey: string;
  baseUrl?: string;
  maxRetries?: number;
  /** Longest single wait between retries. */
  maxWaitMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

type ChatCompletion = {
  model?: string;
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string; code?: string; failed_generation?: string };
};

const roughTokens = (s: string) => Math.ceil(s.length / 3.5);

const STOP: Record<string, string> = { stop: 'end', length: 'length', content_filter: 'refusal' };

export function createGroqProvider(opts: GroqOptions): LlmProvider {
  const baseUrl = opts.baseUrl ?? 'https://api.groq.com/openai/v1';
  const doFetch = opts.fetch ?? fetch;
  const wait = opts.sleep ?? sleep;
  const maxRetries = opts.maxRetries ?? 5;
  const maxWaitMs = opts.maxWaitMs ?? 70_000;

  async function send(req: LlmRequest) {
    return doFetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      body: JSON.stringify({
        model: req.model,
        temperature: 0,
        seed: 0,
        max_completion_tokens: req.maxOutputTokens,
        ...(req.effort ? { reasoning_effort: req.effort } : {}),
        ...(req.json ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.prompt },
        ],
      }),
    });
  }

  return {
    name: 'groq',
    async complete(req): Promise<LlmResponse> {
      const t0 = Date.now();
      for (let attempt = 0; ; attempt++) {
        let res: Response;
        try {
          res = await send(req);
        } catch (err) {
          if (attempt >= maxRetries) throw new LlmError(`Groq request failed: ${err}`, 'groq');
          await wait(retryDelay(attempt, null, maxWaitMs));
          continue;
        }
        const body = (await res.json().catch(() => ({}))) as ChatCompletion;
        if (res.ok) {
          const choice = body.choices?.[0];
          return {
            text: choice?.message?.content ?? '',
            model: body.model ?? req.model,
            usage: {
              inputTokens: body.usage?.prompt_tokens ?? 0,
              outputTokens: body.usage?.completion_tokens ?? 0,
            },
            stop: STOP[choice?.finish_reason ?? ''] ?? choice?.finish_reason ?? 'unknown',
            ms: Date.now() - t0,
          };
        }
        // In JSON mode Groq refuses replies that aren't valid JSON. Hand the text on anyway:
        // the validator reports it, and it is never cached.
        if (res.status === 400 && body.error?.code === 'json_validate_failed') {
          const text = body.error.failed_generation ?? '';
          return {
            text,
            model: req.model,
            usage: {
              inputTokens: roughTokens(req.system) + roughTokens(req.prompt),
              outputTokens: roughTokens(text),
            },
            stop: 'invalid_json',
            ms: Date.now() - t0,
          };
        }
        if (!isRetryableStatus(res.status) || attempt >= maxRetries) {
          throw new LlmError(
            `Groq ${res.status}: ${body.error?.message ?? res.statusText}`,
            'groq',
            res.status,
          );
        }
        const hint =
          parseWait(res.headers.get('retry-after')) ??
          parseWait(res.headers.get('x-ratelimit-reset-tokens'));
        await wait(retryDelay(attempt, hint, maxWaitMs));
      }
    },
  };
}
