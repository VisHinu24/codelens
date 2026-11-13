import type { PipelineModule, SourceRef } from './common';
import { makeEvidenceId, stableId, type Evidence, type EvidenceId } from './evidence';
import { SEVERITIES, type Finding, type FindingCategory, type Severity } from './finding';

const MAX_SNIPPET = 300;

/** Collects evidence (with stable IDs) and the findings that cite it, for one pipeline module. */
export class FindingsBuilder {
  private evidenceById = new Map<string, Evidence>();
  private byId = new Map<string, Finding>();

  constructor(private readonly opts: { module: PipelineModule; stage: string }) {}

  file(ref: SourceRef, snippet?: string): EvidenceId {
    const id = makeEvidenceId('file', ref.file, ref.line ?? 0, ref.endLine ?? 0);
    if (!this.evidenceById.has(id)) {
      this.evidenceById.set(id, {
        id,
        kind: 'file',
        stage: this.opts.stage,
        ref,
        ...(snippet ? { snippet: snippet.slice(0, MAX_SNIPPET) } : {}),
      });
    }
    return id;
  }

  /** A range of lines in a stored log (object-storage key). */
  log(logKey: string, lines: [number, number], excerpt?: string): EvidenceId {
    const id = makeEvidenceId('log', logKey, lines[0], lines[1]);
    if (!this.evidenceById.has(id)) {
      this.evidenceById.set(id, {
        id,
        kind: 'log',
        stage: this.opts.stage,
        logKey,
        lines,
        ...(excerpt ? { excerpt: excerpt.slice(0, MAX_SNIPPET * 2) } : {}),
      });
    }
    return id;
  }

  /**
   * Cites a stored log: the last `tail` lines, or, when `needle` is found, a few lines around
   * its first occurrence. Returns null for an empty log.
   */
  logExcerpt(
    logKey: string,
    text: string,
    opts: { tail?: number; needle?: string | null } = {},
  ): EvidenceId | null {
    if (!text.trim()) return null;
    const lines = text.split('\n');
    let start = Math.max(1, lines.length - (opts.tail ?? 30));
    let end = lines.length;
    if (opts.needle) {
      const i = lines.findIndex((l) => l.includes(opts.needle!.slice(0, 120)));
      if (i >= 0) {
        start = Math.max(1, i + 1 - 3);
        end = Math.min(lines.length, i + 1 + 15);
      }
    }
    return this.log(logKey, [start, end], lines.slice(start - 1, end).join('\n'));
  }

  /** One request in `api-traces.jsonl`. */
  trace(
    traceKey: string,
    traceIndex: number,
    request: { method: string; path: string; status?: number },
  ): EvidenceId {
    const id = makeEvidenceId('api_trace', traceKey, traceIndex);
    if (!this.evidenceById.has(id)) {
      this.evidenceById.set(id, {
        id,
        kind: 'api_trace',
        stage: this.opts.stage,
        traceKey,
        traceIndex,
        method: request.method,
        path: request.path,
        ...(request.status !== undefined ? { status: request.status } : {}),
      });
    }
    return id;
  }

  tool(tool: string, outputKey: string, ruleId?: string, ref?: SourceRef): EvidenceId {
    const id = makeEvidenceId(
      'tool',
      tool,
      outputKey,
      ruleId ?? '',
      ref?.file ?? '',
      ref?.line ?? 0,
    );
    if (!this.evidenceById.has(id)) {
      this.evidenceById.set(id, {
        id,
        kind: 'tool',
        stage: this.opts.stage,
        tool,
        outputKey,
        ruleId,
        ref,
      });
    }
    return id;
  }

  add(f: {
    ruleId: string;
    category: FindingCategory;
    severity: Severity;
    title: string;
    detail: string;
    evidence: EvidenceId[];
    /** `ai` for findings a model wrote (after the evidence validator kept them). */
    source?: Finding['source'];
  }) {
    if (f.evidence.length === 0) return; // every finding must cite evidence
    const id = stableId('f', f.ruleId, ...f.evidence);
    this.byId.set(id, {
      id,
      module: this.opts.module,
      category: f.category,
      severity: f.severity,
      title: f.title,
      detail: f.detail,
      evidence: f.evidence,
      source: f.source ?? 'deterministic',
      ruleId: f.ruleId,
    });
  }

  get findings(): Finding[] {
    return [...this.byId.values()].sort(
      (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
    );
  }

  get evidence(): Evidence[] {
    return [...this.evidenceById.values()];
  }
}
