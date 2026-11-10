/**
 * M6 end to end: the computed parts (architecture facts, feature map, diagrams, API table)
 * always run; the AI parts (architecture summary, feature names) run when an AI session is
 * given, and everything they say goes through the evidence validator first. If the AI is off or
 * fails, the report still has every computed part, with the reason the AI part is missing.
 */
import {
  buildDigest,
  digestChunks,
  estimateTokens,
  PROMPTS,
  validateReply,
  type AiClaim,
  type AiRun,
  type RejectedClaim,
} from '@codelens/ai';
import { architectureText, buildArchitecture, type ArchitectureFacts } from './architecture';
import {
  apiTable,
  apiTableMarkdown,
  architectureMermaid,
  erMermaid,
  type ApiRow,
} from './diagrams';
import { buildFeatureMap, type Feature } from './features';
import type { UnderstandingInput } from './input';

export type AiPart<T> =
  | ({ status: 'completed' } & T)
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string };

export type ArchitectureSummary = {
  claims: AiClaim[];
  rejected: RejectedClaim[];
  parseError?: string;
};

export type FeatureNaming = {
  named: number;
  rejected: Array<{ value: unknown; reason: string }>;
};

export type Understanding = {
  architecture: Omit<ArchitectureFacts, 'fileLayer'>;
  summary: AiPart<ArchitectureSummary>;
  features: Feature[];
  featureNaming: AiPart<FeatureNaming>;
  diagrams: { architecture: string; er: string | null };
  api: { rows: ApiRow[]; markdown: string };
};

const MARGIN = 200;

/** The architecture facts, then as much of the code digest as fits in one call. */
export function summaryInput(
  input: UnderstandingInput,
  facts: ArchitectureFacts,
  maxInputPerCall: number,
) {
  const head = architectureText(facts);
  const room =
    maxInputPerCall -
    estimateTokens(PROMPTS.architectureSummary.system) -
    estimateTokens(head) -
    MARGIN;
  if (room < 400) return head;
  const digest = buildDigest({
    manifest: input.manifest,
    functions: input.functions,
    importGraph: input.importGraph,
    lineCounts: input.lineCounts,
    evidence: input.evidence ?? [],
    maxEvidence: 40,
  });
  return `${head}\n\n${digestChunks(digest, room)[0]}`;
}

/** One line per feature: what the model sees when naming it. */
export function featureLine(f: Feature) {
  const pages = f.pages.map((p) => `${p.path} (${p.component})`);
  const routes = f.routes.map((r) => `${r.method} ${r.path}`);
  const list = (xs: string[], n: number) =>
    xs.length
      ? `${xs.slice(0, n).join(', ')}${xs.length > n ? ` (+${xs.length - n} more)` : ''}`
      : 'none';
  return `${f.id} | pages: ${list(pages, 5)} | routes: ${list(routes, 8)} | models: ${list(f.models, 5)}`;
}

/** Groups feature lines into inputs that fit one call each. */
export function featureChunks(features: readonly Feature[], maxInputPerCall: number) {
  const room = maxInputPerCall - estimateTokens(PROMPTS.featureNames.system) - MARGIN;
  const chunks: Feature[][] = [];
  let cur: Feature[] = [];
  let size = 0;
  for (const f of features) {
    const t = estimateTokens(featureLine(f));
    if (cur.length && size + t > room) {
      chunks.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(f);
    size += t;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

const clean = (s: string) =>
  s
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Checks a naming reply: only known ids, a short name, a one-sentence description. */
export function validateFeatureNames(text: string, ids: ReadonlySet<string>) {
  const named = new Map<string, { name: string; description: string | null }>();
  const rejected: FeatureNaming['rejected'] = [];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  let list: unknown;
  try {
    list =
      start >= 0 && end > start
        ? (JSON.parse(text.slice(start, end + 1)) as { features?: unknown }).features
        : undefined;
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list))
    return { named, rejected: [{ value: text.slice(0, 200), reason: 'not_json' }] };
  for (const item of list) {
    const v = item as { id?: unknown; name?: unknown; description?: unknown };
    if (typeof v?.id !== 'string' || !ids.has(v.id)) {
      rejected.push({ value: item, reason: 'unknown_feature_id' });
      continue;
    }
    const name = typeof v.name === 'string' ? clean(v.name).replace(/^["']|["']$/g, '') : '';
    if (name.length < 2 || name.length > 60) {
      rejected.push({ value: item, reason: 'bad_name' });
      continue;
    }
    if (named.has(v.id)) {
      rejected.push({ value: item, reason: 'duplicate_id' });
      continue;
    }
    const desc = typeof v.description === 'string' ? clean(v.description).slice(0, 300) : '';
    named.set(v.id, { name, description: desc || null });
  }
  return { named, rejected };
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);

export async function understand(
  input: UnderstandingInput,
  ai?: { run: AiRun; maxInputPerCall: number } | { off: string },
): Promise<Understanding> {
  const facts = buildArchitecture(input);
  const features = buildFeatureMap(input);
  const rows = apiTable(features);
  const { fileLayer: _layers, ...architecture } = facts;
  void _layers;
  const out: Understanding = {
    architecture,
    summary: { status: 'skipped', reason: 'AI is off' },
    features,
    featureNaming: { status: 'skipped', reason: 'AI is off' },
    diagrams: {
      architecture: architectureMermaid(facts, input.manifest),
      er: erMermaid(input.manifest),
    },
    api: { rows, markdown: apiTableMarkdown(rows) },
  };
  if (!ai || 'off' in ai) {
    const reason = ai && 'off' in ai ? ai.off : 'AI is off';
    out.summary = { status: 'skipped', reason };
    out.featureNaming = { status: 'skipped', reason };
    return out;
  }

  const ctx = {
    evidenceIds: new Set((input.evidence ?? []).map((e) => e.id)),
    lineCounts: input.lineCounts,
  };
  try {
    const reply = await ai.run.ask(
      PROMPTS.architectureSummary,
      summaryInput(input, facts, ai.maxInputPerCall),
    );
    const v = validateReply(reply.text, ctx);
    out.summary = {
      status: 'completed',
      claims: v.accepted,
      rejected: v.rejected,
      ...(v.parseError ? { parseError: v.parseError } : {}),
    };
  } catch (err) {
    out.summary = { status: 'failed', reason: reasonOf(err) };
  }

  if (!features.length) {
    out.featureNaming = { status: 'skipped', reason: 'No features were found' };
    return out;
  }
  const naming: FeatureNaming = { named: 0, rejected: [] };
  try {
    for (const chunk of featureChunks(features, ai.maxInputPerCall)) {
      const reply = await ai.run.ask(PROMPTS.featureNames, chunk.map(featureLine).join('\n'));
      const v = validateFeatureNames(reply.text, new Set(chunk.map((f) => f.id)));
      naming.rejected.push(...v.rejected);
      for (const f of chunk) {
        const n = v.named.get(f.id);
        if (!n) continue;
        f.name = n.name;
        f.description = n.description;
        f.nameSource = 'ai';
        naming.named++;
      }
    }
    out.featureNaming = { status: 'completed', ...naming };
  } catch (err) {
    // Features named before the failure keep their names; the rest keep the derived ones.
    out.featureNaming = { status: 'failed', reason: reasonOf(err) };
  }
  out.api = { rows: apiTable(features), markdown: apiTableMarkdown(apiTable(features)) };
  return out;
}
