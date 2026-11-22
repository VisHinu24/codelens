/**
 * M7 end to end: pick the riskiest files, review each against the checklist (AI), compare the
 * code with common tutorials (computed), and turn both into findings. Every M7 finding is
 * `code_quality`, so it is shown with severity and evidence but never scored (`isScored`).
 */
import { AiBudgetError, PROMPTS, type AiRun } from '@codelens/ai';
import { FindingsBuilder, type Evidence, type Finding } from '@codelens/shared';
import {
  CHECK_LABEL,
  reviewBudget,
  reviewView,
  validateReview,
  type ReviewFinding,
  type ReviewRejection,
} from './checklist';
import type { ReviewInput } from './input';
import { pickRiskFiles, type RiskFile } from './risk';
import {
  compareToReferences,
  projectFingerprints,
  type ReferenceSet,
  type SimilarityResult,
} from './similarity';

export type FileReview = {
  file: string;
  partial: boolean;
  shown: Array<[number, number]>;
  findings: ReviewFinding[];
  rejected: ReviewRejection[];
  parseError?: string;
  cached: boolean;
};

export type ReviewPart =
  | { status: 'completed'; files: FileReview[]; stoppedEarly?: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string; files: FileReview[] };

export type ReviewResult = {
  riskFiles: RiskFile[];
  review: ReviewPart;
  similarity: SimilarityResult | { skipped: string };
  findings: Finding[];
  evidence: Evidence[];
};

export type ReviewOptions = {
  ai?: { run: AiRun; maxInputPerCall: number } | { off: string };
  references?: ReferenceSet | null;
  /** The project's repo URL: it is never compared with itself. */
  repoUrl?: string;
  /** Files to review (default 6). */
  count?: number;
};

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);

/** What static analysis already reported about a file, so the review doesn't repeat it. */
function alreadyReported(input: ReviewInput, file: string) {
  const fileOf = new Map((input.staticEvidence ?? []).map((e) => [e.id, e.ref?.file]));
  return (input.staticFindings ?? [])
    .filter((f) => f.evidence.some((id) => fileOf.get(id) === file))
    .map((f) => f.title);
}

const snippet = (text: string | undefined, line: number, endLine: number) =>
  (text ?? '')
    .split('\n')
    .slice(line - 1, Math.min(endLine, line + 7))
    .join('\n');

const pct = (x: number) => `${Math.round(x * 100)}%`;

export async function runReview(
  input: ReviewInput,
  opts: ReviewOptions = {},
): Promise<ReviewResult> {
  const fb = new FindingsBuilder({ module: 'M7', stage: 'quality_review' });
  const riskFiles = pickRiskFiles(input, opts.count ?? 6);

  // 1. Checklist review (AI).
  let review: ReviewPart;
  if (!opts.ai || 'off' in opts.ai) {
    review = { status: 'skipped', reason: opts.ai && 'off' in opts.ai ? opts.ai.off : 'AI is off' };
  } else if (!riskFiles.length) {
    review = { status: 'skipped', reason: 'No source files to review' };
  } else {
    const files: FileReview[] = [];
    let stopped: string | undefined;
    for (const risk of riskFiles) {
      const text = input.fileText(risk.file);
      if (text === undefined) continue;
      const view = reviewView(
        risk,
        text,
        input.functions,
        alreadyReported(input, risk.file),
        reviewBudget(opts.ai.maxInputPerCall),
      );
      try {
        const reply = await opts.ai.run.ask(PROMPTS.qualityReview, view.text);
        const v = validateReview(reply.text, view, input.lineCounts);
        files.push({
          file: risk.file,
          partial: view.partial,
          shown: view.shown,
          findings: v.findings,
          rejected: v.rejected,
          ...(v.parseError ? { parseError: v.parseError } : {}),
          cached: reply.cached,
        });
      } catch (err) {
        // A budget stop or a provider failure ends the review; files already done are kept.
        stopped = `${risk.file}: ${reasonOf(err)}`;
        if (!(err instanceof AiBudgetError) && !files.length) {
          review = { status: 'failed', reason: stopped, files };
        }
        break;
      }
    }
    review ??= { status: 'completed', files, ...(stopped ? { stoppedEarly: stopped } : {}) };
    for (const f of review.status === 'failed' ? [] : files)
      for (const x of f.findings)
        fb.add({
          ruleId: `ai:${x.check}:${x.title}`,
          category: 'code_quality',
          severity: x.severity,
          title: `${CHECK_LABEL[x.check]}: ${x.title}`,
          detail: `${x.detail ? `${x.detail} ` : ''}(AI review of ${x.file}; informational, not scored.)`,
          evidence: [
            fb.file(
              { file: x.file, line: x.line, endLine: x.endLine },
              snippet(input.fileText(x.file), x.line, x.endLine),
            ),
          ],
          source: 'ai',
        });
  }

  // 2. Similarity to common tutorials (computed).
  let similarity: ReviewResult['similarity'];
  if (!opts.references?.references.length) {
    similarity = { skipped: 'No reference set loaded' };
  } else {
    const files = [...input.lineCounts.keys()].map((file) => ({
      file,
      text: input.fileText(file) ?? '',
    }));
    similarity = compareToReferences(projectFingerprints(files), opts.references, {
      ...(opts.repoUrl ? { repoUrl: opts.repoUrl } : {}),
    });
    for (const m of similarity.matches) {
      const top = m.topFiles.slice(0, 3);
      fb.add({
        ruleId: `similarity:${m.referenceId}`,
        category: 'code_quality',
        severity: 'info',
        title: `Code similar to a known tutorial: ${m.name} (${pct(m.similarity)})`,
        detail: `${pct(m.similarity)} of this project's code fingerprints (${m.shared} of ${m.projectFingerprints}, common boilerplate excluded) also appear in ${m.repoUrl}. Most shared: ${top.map((t) => `${t.file} (${t.shared})`).join(', ')}. Building on a well-known tutorial is common in student work and can be fine; this is shown so the evaluator can ask about it, not as a verdict.`,
        evidence: top.map((t) => fb.file({ file: t.file, line: t.line, endLine: t.endLine })),
      });
    }
  }

  return { riskFiles, review, similarity, findings: fb.findings, evidence: fb.evidence };
}
