import type { PipelineModule, SourceRef } from './common';
import { makeEvidenceId, stableId, type Evidence, type EvidenceId } from './evidence';
import type { Finding, FindingCategory, Severity } from './finding';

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
      source: 'deterministic',
    });
  }

  get findings(): Finding[] {
    const order: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];
    return [...this.byId.values()].sort(
      (a, b) => order.indexOf(a.severity) - order.indexOf(b.severity),
    );
  }

  get evidence(): Evidence[] {
    return [...this.evidenceById.values()];
  }
}
