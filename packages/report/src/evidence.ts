/**
 * Finds a piece of evidence across the files stages stored it in, and returns it masked. A
 * re-run reuses findings from the evaluation it came from, so lookups walk the `rerunOfId` chain,
 * and a storage key read from a file is only followed when it belongs to that chain.
 */
import type { PrismaClient } from '@codelens/db';
import type { Storage } from '@codelens/server';
import {
  artefactKeys,
  EvidenceSchema,
  type Evidence,
  type EvidenceDetail,
  type EvidenceRef,
  type SourceRef,
  type TraceDetail,
} from '@codelens/shared';
import { maskBody, maskHeaders, maskText } from './mask';

export type EvidenceDeps = { prisma: PrismaClient; storage: Storage; orgId: string };

const MAX_CHAIN = 10;
const LOG_CONTEXT = 3;
const MAX_LOG_LINES = 200;

/** This evaluation, then the ones it was re-run from. */
export async function evaluationChain(prisma: PrismaClient, id: string) {
  const chain: string[] = [];
  let next: string | null = id;
  while (next && chain.length < MAX_CHAIN && !chain.includes(next)) {
    chain.push(next);
    const row: { rerunOfId: string | null } | null = await prisma.evaluation.findUnique({
      where: { id: next },
      select: { rerunOfId: true },
    });
    next = row?.rerunOfId ?? null;
  }
  return chain;
}

export async function readOptionalJson<T>(storage: Storage, key: string): Promise<T | null> {
  return (await storage.exists(key)) ? storage.getJson<T>(key) : null;
}

/** Every evidence item of the chain by id; the newest evaluation's copy wins. */
export async function loadEvidence(deps: EvidenceDeps, chain: readonly string[]) {
  const byId = new Map<string, Evidence>();
  for (const id of chain) {
    const k = artefactKeys(deps.orgId, id);
    const files = [
      k.staticFile('evidence.json'),
      k.setupFile('evidence.json'),
      k.runtimeFile('evidence.json'),
      k.apiFile('evidence.json'),
      k.aiFile('review-evidence.json'),
    ];
    const lists = await Promise.all(
      files.map((f) => readOptionalJson<unknown[]>(deps.storage, f).catch(() => null)),
    );
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        const parsed = EvidenceSchema.safeParse(raw);
        if (parsed.success && !byId.has(parsed.data.id)) byId.set(parsed.data.id, parsed.data);
      }
    }
  }
  return byId;
}

const refLabel = (ref: SourceRef) =>
  ref.line
    ? `${ref.file}:${ref.line}${ref.endLine && ref.endLine !== ref.line ? `-${ref.endLine}` : ''}`
    : ref.file;

export function evidenceLabel(e: Evidence): string {
  switch (e.kind) {
    case 'file':
      return refLabel(e.ref);
    case 'log':
      return `${e.logKey.split('/').pop()}:${e.lines[0]}`;
    case 'api_trace':
      return `${e.method} ${e.path} #${e.traceIndex}`;
    case 'tool':
      return e.ref ? refLabel(e.ref) : (e.ruleId ?? e.tool);
  }
}

/**
 * The citation an audience sees. Evaluators can open everything. Shared views get source
 * locations as plain text, and nothing that points at logs or API traces.
 */
export function evidenceRef(e: Evidence, canOpen: boolean): EvidenceRef | null {
  if (canOpen) return { id: e.id, kind: e.kind, label: evidenceLabel(e) };
  if (e.kind === 'file') return { id: null, kind: 'file', label: refLabel(e.ref) };
  if (e.kind === 'tool' && e.ref) return { id: null, kind: 'tool', label: refLabel(e.ref) };
  return null;
}

const belongsToChain = (key: string, orgId: string, chain: readonly string[]) =>
  chain.some((id) => key.startsWith(`${artefactKeys(orgId, id).root}/`));

type StoredTrace = {
  case: string;
  request: {
    method: string;
    url: string;
    headers?: Record<string, unknown>;
    body?: unknown;
  };
  response:
    | { error: string; ms: number }
    | { status: number; ms: number; contentType: string; size: number; body: string };
  crashed?: boolean;
};

async function readTrace(storage: Storage, key: string, index: number) {
  if (!(await storage.exists(key))) return null;
  const line = (await storage.getText(key)).split('\n')[index];
  if (!line?.trim()) return null;
  try {
    return JSON.parse(line) as StoredTrace;
  } catch {
    return null;
  }
}

function traceDetail(t: StoredTrace): TraceDetail {
  const r = t.response;
  return {
    case: t.case,
    request: {
      method: t.request.method,
      url: maskText(t.request.url),
      headers: maskHeaders(t.request.headers ?? {}),
      body: maskBody(t.request.body),
    },
    response:
      'error' in r
        ? { error: maskText(r.error), ms: r.ms }
        : {
            status: r.status,
            ms: r.ms,
            contentType: r.contentType,
            size: r.size,
            body: maskBody(r.body) ?? '',
          },
    crashed: !!t.crashed,
  };
}

/** One evidence item, masked, or null when it doesn't exist or can't be read. */
export async function resolveEvidence(
  deps: EvidenceDeps,
  evaluationId: string,
  evidenceId: string,
): Promise<EvidenceDetail | null> {
  const chain = await evaluationChain(deps.prisma, evaluationId);
  const e = (await loadEvidence(deps, chain)).get(evidenceId);
  if (!e) return null;
  const base = {
    id: e.id,
    label: maskText(evidenceLabel(e)),
    summary: e.summary ? maskText(e.summary) : null,
  };
  switch (e.kind) {
    case 'file':
      return { ...base, kind: 'file', snippet: e.snippet ? maskText(e.snippet) : null };
    case 'tool':
      return { ...base, kind: 'tool', tool: e.tool, ruleId: e.ruleId ?? null };
    case 'log': {
      if (!belongsToChain(e.logKey, deps.orgId, chain) || !(await deps.storage.exists(e.logKey))) {
        if (!e.excerpt) return null;
        const lines = e.excerpt.split('\n').slice(0, MAX_LOG_LINES);
        return {
          ...base,
          kind: 'log',
          firstLine: e.lines[0],
          lines: lines.map((text, i) => ({
            number: e.lines[0] + i,
            text: maskText(text),
            cited: true,
          })),
        };
      }
      const all = (await deps.storage.getText(e.logKey)).split('\n');
      const first = Math.max(1, e.lines[0] - LOG_CONTEXT);
      const last = Math.min(all.length, e.lines[1] + LOG_CONTEXT, first + MAX_LOG_LINES - 1);
      return {
        ...base,
        kind: 'log',
        firstLine: first,
        lines: all.slice(first - 1, last).map((text, i) => {
          const number = first + i;
          return {
            number,
            text: maskText(text),
            cited: number >= e.lines[0] && number <= e.lines[1],
          };
        }),
      };
    }
    case 'api_trace': {
      if (!belongsToChain(e.traceKey, deps.orgId, chain)) return null;
      const trace = await readTrace(deps.storage, e.traceKey, e.traceIndex);
      return trace ? { ...base, kind: 'api_trace', ...traceDetail(trace) } : null;
    }
  }
}

/** One request of this evaluation's API tests, masked. */
export async function resolveTrace(
  deps: EvidenceDeps,
  evaluationId: string,
  index: number,
): Promise<EvidenceDetail | null> {
  const key = artefactKeys(deps.orgId, evaluationId).apiTraces;
  const trace = await readTrace(deps.storage, key, index);
  if (!trace) return null;
  return {
    id: `trace-${index}`,
    kind: 'api_trace',
    label: maskText(`${trace.request.method} ${trace.request.url} #${index}`),
    summary: null,
    ...traceDetail(trace),
  };
}
