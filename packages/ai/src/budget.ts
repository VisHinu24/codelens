/**
 * Token budget per run (PRD: at most 400k input tokens) and the usage ledger that tracks cost
 * per run. A call that would cross the budget is refused before anything is sent.
 */
import { costUsd } from './pricing';
import type { LlmUsage, ProviderName } from './types';

/** Conservative estimate for code-heavy text (about 3.5 characters per token). */
export const estimateTokens = (text: string) => Math.ceil(text.length / 3.5);

export class AiBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiBudgetError';
  }
}

export type LedgerEntry = {
  task: string;
  promptId: string;
  provider: ProviderName;
  model: string;
  /** Served from the cache: nothing was sent and nothing billed. */
  cached: boolean;
  usage: LlmUsage;
  /** Null when the model has no known price. */
  costUsd: number | null;
  ms: number;
  stop: string;
};

export type RunUsage = {
  calls: number;
  cachedCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** List-price cost of the calls actually made (cached calls cost nothing). */
  costUsd: number;
  /** Calls whose model has no price, so `costUsd` leaves them out. */
  unpricedCalls: number;
  inputBudget: number;
  byModel: Record<string, { calls: number; inputTokens: number; outputTokens: number }>;
};

export function createLedger(inputBudget: number) {
  const entries: LedgerEntry[] = [];
  let inputUsed = 0;
  return {
    entries: entries as readonly LedgerEntry[],
    get inputUsed() {
      return inputUsed;
    },
    /** Throws when `estimate` more input tokens would cross the run budget. */
    check(estimate: number) {
      if (inputUsed + estimate > inputBudget)
        throw new AiBudgetError(
          `Run input budget reached: ${inputUsed} used + ${estimate} needed > ${inputBudget}`,
        );
    },
    record(e: Omit<LedgerEntry, 'costUsd'>) {
      const entry = { ...e, costUsd: e.cached ? 0 : costUsd(e.model, e.usage) };
      entries.push(entry);
      if (!e.cached) inputUsed += e.usage.inputTokens;
      return entry;
    },
    summary(): RunUsage {
      const live = entries.filter((e) => !e.cached);
      const byModel: RunUsage['byModel'] = {};
      for (const e of live) {
        const m = (byModel[e.model] ??= { calls: 0, inputTokens: 0, outputTokens: 0 });
        m.calls++;
        m.inputTokens += e.usage.inputTokens;
        m.outputTokens += e.usage.outputTokens;
      }
      return {
        calls: entries.length,
        cachedCalls: entries.length - live.length,
        inputTokens: inputUsed,
        outputTokens: live.reduce((n, e) => n + e.usage.outputTokens, 0),
        costUsd: Number(live.reduce((n, e) => n + (e.costUsd ?? 0), 0).toFixed(6)),
        unpricedCalls: live.filter((e) => e.costUsd === null).length,
        inputBudget,
        byModel,
      };
    },
  };
}
export type Ledger = ReturnType<typeof createLedger>;
