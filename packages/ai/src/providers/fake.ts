/** Scripted provider for tests and offline runs: no network, answers from a function. */
import type { LlmProvider, LlmRequest, LlmResponse } from '../types';

export type FakeReply = string | { text: string; stop?: string; outputTokens?: number };

/** Rough count for fake usage numbers (about 4 characters per token). */
const roughTokens = (s: string) => Math.ceil(s.length / 4);

export function createFakeProvider(
  reply: (req: LlmRequest) => FakeReply | Promise<FakeReply>,
): LlmProvider & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return {
    name: 'fake',
    calls,
    async complete(req): Promise<LlmResponse> {
      calls.push(req);
      const r = await reply(req);
      const out = typeof r === 'string' ? { text: r } : r;
      return {
        text: out.text,
        model: req.model,
        usage: {
          inputTokens: roughTokens(req.system) + roughTokens(req.prompt),
          outputTokens: out.outputTokens ?? roughTokens(out.text),
        },
        stop: out.stop ?? 'end',
        ms: 0,
      };
    },
  };
}
