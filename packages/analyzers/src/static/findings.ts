import {
  makeEvidenceId,
  stableId,
  type Evidence,
  type EvidenceId,
  type Finding,
  type FindingCategory,
  type Severity,
  type SourceRef,
} from '@codelens/shared';

const STAGE = 'static_analysis';
const MAX_SNIPPET = 300;

/** Collects evidence (with stable IDs) and the findings that cite it. */
export class FindingsBuilder {
  private evidenceById = new Map<string, Evidence>();
  private byId = new Map<string, Finding>();

  file(ref: SourceRef, snippet?: string): EvidenceId {
    const id = makeEvidenceId('file', ref.file, ref.line ?? 0, ref.endLine ?? 0);
    if (!this.evidenceById.has(id)) {
      this.evidenceById.set(id, {
        id,
        kind: 'file',
        stage: STAGE,
        ref,
        ...(snippet ? { snippet: snippet.slice(0, MAX_SNIPPET) } : {}),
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
      this.evidenceById.set(id, { id, kind: 'tool', stage: STAGE, tool, outputKey, ruleId, ref });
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
      module: 'M2',
      category: f.category,
      severity: f.severity,
      title: f.title,
      detail: f.detail,
      evidence: f.evidence,
      source: 'deterministic',
    });
  }

  get findings() {
    const order: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];
    return [...this.byId.values()].sort(
      (a, b) => order.indexOf(a.severity) - order.indexOf(b.severity),
    );
  }

  get evidence() {
    return [...this.evidenceById.values()];
  }
}
