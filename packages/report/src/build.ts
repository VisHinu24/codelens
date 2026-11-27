/**
 * Builds the report from stored results. Composed on read, because scores change on every
 * override or re-weight. What each audience receives is decided here, on the server, so a shared
 * view can't reveal a field by a client forgetting to hide it. A missing artefact only affects
 * its own section.
 */
import type { Prisma } from '@codelens/db';
import {
  artefactKeys,
  CATEGORY_LABELS,
  isScored,
  SCORE_CATEGORIES,
  STAGES,
  StageStatusMapSchema,
  TIER_LABELS,
  UNSUPPORTED_STACK_REASON,
  type Evidence,
  type ReportApiRow,
  type ReportArchitecture,
  type ReportAudience,
  type ReportCategory,
  type ReportFeature,
  type ReportFinding,
  type ReportQuality,
  type ReportRun,
  type ReportScores,
  type ReportSection,
  type ReportView,
  type ReportViva,
  type RunResultValue,
  type ScoreCategory,
  type SectionState,
  type StageName,
  type StageStatusMap,
} from '@codelens/shared';
import {
  evaluationChain,
  evidenceRef,
  loadEvidence,
  readOptionalJson,
  type EvidenceDeps,
} from './evidence';
import { maskText } from './mask';

const BAND_LABELS: Record<string, string> = {
  excellent: 'Excellent',
  good: 'Good',
  average: 'Average',
  needs_work: 'Needs work',
};
const RUN_LABELS: Record<RunResultValue, string> = {
  running: 'Runs',
  partially_running: 'Partly runs',
  failed: 'Does not run',
};
const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

const SECTION_STAGES = {
  scores: ['scoring'],
  run: ['setup', 'runtime'],
  architecture: ['understanding'],
  features: ['understanding'],
  api: ['api_test'],
  issues: ['static_analysis'],
  quality: ['static_analysis', 'quality_review'],
  viva: ['viva'],
} satisfies Record<keyof ReportView['sections'], StageName[]>;

type StoredRun = {
  status?: 'running' | 'partial' | 'failed';
  label?: string;
  causes?: Array<{ part: string; category: string; detail: string }>;
  boot?: { tier?: 1 | 2 | 3 | 4; label?: string };
  backend?: { health?: { ok?: boolean } | null } | null;
  frontend?: { mode?: string | null; health?: { ok?: boolean } | null } | null;
};
type StoredBoot = {
  env?: Array<{ key: string; type: string; source: string; value?: string }>;
  mocks?: Array<{ service: string; host: string; method: string; path: string; count: number }>;
};
type StoredSetup = {
  ok?: boolean;
  node?: string;
  targets?: Array<{ ok?: boolean }>;
};
type StoredApi = {
  routes?: Array<{
    method: string;
    path: string;
    status: 'pass' | 'fail' | 'not_executed';
    reason: string;
    latencyMs: number | null;
    cases?: Array<{ kind: string; status: number | null; trace: number }>;
  }>;
};
type StoredUnderstanding = {
  architecture?: {
    layout?: string;
    frontend?: { dir: string; tool: string } | null;
    backend?: { dir: string; entryFile: string | null; mongo: string } | null;
    sourceFiles?: number;
    layers?: Array<{ label: string; side: string; files: string[] }>;
    keyModules?: Array<{ file: string; layer: string; importedBy: number }>;
    observations?: string[];
    dataFlow?: Record<string, number>;
  };
  summary?: {
    status: string;
    reason?: string;
    claims?: Array<{
      statement: string;
      refs?: Array<{ file: string; line?: number }>;
    }>;
  };
  diagrams?: { architecture?: string; er?: string | null };
};
type StoredReview = {
  review?: { status: string; reason?: string };
  similarity?:
    | { skipped: string }
    | {
        matches: Array<{ name: string; similarity: number }>;
        closest: { name: string; similarity: number } | null;
      };
};
type StoredDetails = {
  formula?: string;
  parts?: ReportCategory['parts'];
  deductions?: ReportCategory['deductions'];
  gate?: string | null;
  reason?: string | null;
  evidence?: Array<{ kind: string; findingId?: string }>;
};
type StoredSummary = {
  deterministicShare?: number;
  excluded?: Array<{ category: string; reason: string }>;
  rubric?: { name?: string; version?: number };
  redFlags?: Array<{ kind: string; title: string; findingId: string }>;
};

const include = {
  submission: true,
  findings: true,
  features: { include: { endpoints: true }, orderBy: { name: 'asc' } },
  endpoints: true,
  scores: true,
  vivaQuestions: { orderBy: { position: 'asc' } },
  vivaSessions: { orderBy: { createdAt: 'desc' } },
} satisfies Prisma.EvaluationInclude;

function sectionState(
  statuses: StageStatusMap,
  stages: readonly StageName[],
  canSeeErrors: boolean,
): Pick<ReportSection<unknown>, 'state' | 'reason'> {
  const list = stages.map((s) => statuses[s]);
  const failed = list.find((s) => s?.status === 'failed');
  if (failed?.status === 'failed') {
    return { state: 'failed', reason: canSeeErrors ? maskText(failed.error) : 'This step failed.' };
  }
  if (list.some((s) => s?.status === 'running')) return { state: 'running', reason: null };
  const skipped = list.find((s) => s?.status === 'skipped');
  if (skipped?.status === 'skipped') {
    return { state: 'skipped', reason: maskText(skipped.reason) };
  }
  if (list.every((s) => !s)) return { state: 'pending', reason: null };
  if (list.some((s) => !s)) return { state: 'running', reason: null };
  return { state: 'completed', reason: null };
}

const stageState = (status: StageStatusMap[StageName]): SectionState => status?.status ?? 'pending';

const runResultOf = (stored: StoredRun | null): RunResultValue | null => {
  if (stored?.status === 'partial') return 'partially_running';
  return stored?.status ?? null;
};

/** Reads an artefact; a damaged one counts as missing, so one file can't break the report. */
async function read<T>(deps: EvidenceDeps, key: string) {
  return readOptionalJson<T>(deps.storage, key).catch(() => null);
}

function toFinding(
  f: {
    id: string;
    severity: ReportFinding['severity'];
    title: string;
    detail: string;
    source: ReportFinding['source'];
    category: string;
    evidence: unknown;
  },
  evidence: Map<string, Evidence>,
  isEvaluator: boolean,
): ReportFinding {
  const ids = Array.isArray(f.evidence) ? (f.evidence as string[]) : [];
  const refs = ids.flatMap((id) => {
    const e = evidence.get(id);
    const ref = e ? evidenceRef(e, isEvaluator) : null;
    return ref ? [{ ...ref, label: maskText(ref.label) }] : [];
  });
  return {
    id: f.id,
    severity: f.severity,
    title: maskText(f.title),
    detail: isEvaluator ? maskText(f.detail) : null,
    source: f.source,
    category: f.category,
    evidence: refs,
  };
}

const bySeverity = (a: ReportFinding, b: ReportFinding) =>
  SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);

const metricLabel = (key: string) => {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The report for one audience, or null when the evaluation isn't in this org. */
export async function buildReport(
  deps: EvidenceDeps,
  id: string,
  audience: ReportAudience,
): Promise<ReportView | null> {
  const e = await deps.prisma.evaluation.findUnique({ where: { id }, include });
  if (!e || e.submission.orgId !== deps.orgId) return null;

  const isEvaluator = audience === 'evaluator';
  const isStudent = audience === 'student';
  const statuses = StageStatusMapSchema.parse(e.stageStatuses);
  const keys = artefactKeys(deps.orgId, id);
  const chain = await evaluationChain(deps.prisma, id);

  const [evidence, run, boot, setup, api, understanding, review, staticReport] = await Promise.all([
    loadEvidence(deps, chain),
    read<StoredRun>(deps, keys.runtimeFile('run.json')),
    read<StoredBoot>(deps, keys.runtimeFile('boot.json')),
    read<StoredSetup>(deps, keys.setupFile('result.json')),
    read<StoredApi>(deps, keys.apiFile('result.json')),
    read<StoredUnderstanding>(deps, keys.aiFile('understanding.json')),
    read<StoredReview>(deps, keys.aiFile('review.json')),
    read<{ metrics?: Record<string, unknown> }>(deps, keys.staticFile('report.json')),
  ]);

  const state = (section: keyof typeof SECTION_STAGES) =>
    sectionState(statuses, SECTION_STAGES[section], isEvaluator);

  // ---- Scores
  const summary = (e.scoreSummary ?? null) as StoredSummary | null;
  const byCategory = new Map(e.scores.map((s) => [s.category, s]));
  const categories: ReportCategory[] = SCORE_CATEGORIES.flatMap((category: ScoreCategory) => {
    const s = byCategory.get(category);
    if (!s) return [];
    const d = (s.details ?? {}) as StoredDetails;
    return [
      {
        category,
        label: CATEGORY_LABELS[category],
        raw: s.raw,
        effectiveRaw: s.overrideRaw ?? s.raw,
        included: s.included,
        source: s.source,
        weight: s.weight,
        weighted: s.weighted,
        adjusted: s.overrideRaw !== null,
        overrideNote: isStudent ? null : (s.overrideNote ?? null),
        formula: d.formula ?? '',
        parts: d.parts ?? [],
        deductions: d.deductions ?? [],
        gate: d.gate ?? null,
        reason: d.reason ?? null,
        findingIds: (d.evidence ?? []).flatMap((x) =>
          x.kind === 'finding' && x.findingId ? [x.findingId] : [],
        ),
      },
    ];
  });
  const scores: ReportScores | null =
    e.scoreTotal !== null && e.scoreBand
      ? {
          total: e.scoreTotal,
          band: e.scoreBand,
          bandLabel: BAND_LABELS[e.scoreBand] ?? e.scoreBand,
          rubric: {
            name: summary?.rubric?.name ?? 'CodeLens default',
            version: summary?.rubric?.version ?? 1,
          },
          deterministicShare: summary?.deterministicShare ?? null,
          excluded: summary?.excluded ?? [],
          categories,
        }
      : null;

  // ---- Run
  const runResult = e.runResult ?? runResultOf(run);
  const tier = run?.boot?.tier ?? null;
  const targets = setup?.targets ?? [];
  const causes = (run?.causes ?? []).map((c) => ({
    part: c.part,
    category: c.category,
    detail: maskText(c.detail),
  }));
  const runData: ReportRun | null =
    run || setup
      ? {
          status: runResult,
          label: run?.label ?? null,
          tier,
          tierLabel: tier ? TIER_LABELS[tier] : null,
          causes,
          install: setup
            ? {
                ok: !!setup.ok,
                node: setup.node ?? null,
                packages: targets.length,
                installed: targets.filter((t) => t.ok).length,
              }
            : null,
          backend: run?.backend ? { ok: !!run.backend.health?.ok } : null,
          frontend: run?.frontend
            ? { ok: !!run.frontend.health?.ok, mode: run.frontend.mode ?? null }
            : null,
          env: isEvaluator
            ? (boot?.env ?? []).map((v) => ({
                key: v.key,
                type: v.type,
                origin: v.source,
                value: v.source === 'evaluator' ? null : (v.value ?? null),
              }))
            : [],
          mocks: (boot?.mocks ?? []).map((m) => ({
            service: m.service,
            count: m.count,
            host: isEvaluator ? m.host : null,
            method: isEvaluator ? m.method : null,
            path: isEvaluator ? maskText(m.path.split('?')[0] ?? '') : null,
          })),
        }
      : null;

  // ---- Architecture
  const a = understanding?.architecture;
  const s = understanding?.summary;
  const architecture: ReportArchitecture | null = a
    ? {
        summary:
          s?.status === 'completed'
            ? (s.claims ?? []).map((c) => ({
                statement: maskText(c.statement),
                refs: (c.refs ?? []).map((r) => (r.line ? `${r.file}:${r.line}` : r.file)),
              }))
            : [],
        summaryNote: s && s.status !== 'completed' ? (s.reason ?? null) : null,
        layout: a.layout ?? null,
        frontend: a.frontend ? `${a.frontend.tool} in ${a.frontend.dir}` : null,
        backend: a.backend
          ? `${a.backend.entryFile ?? a.backend.dir}${a.backend.mongo ? ` with ${a.backend.mongo}` : ''}`
          : null,
        sourceFiles: a.sourceFiles ?? 0,
        layers: (a.layers ?? []).map((l) => ({
          label: l.label,
          side: l.side,
          files: l.files.length,
        })),
        keyModules: (a.keyModules ?? []).slice(0, 8).map((m) => ({
          file: m.file,
          layer: m.layer,
          importedBy: m.importedBy,
        })),
        observations: a.observations ?? [],
        dataFlow: a.dataFlow ?? {},
        diagrams: {
          architecture: understanding?.diagrams?.architecture ?? null,
          er: understanding?.diagrams?.er ?? null,
        },
      }
    : null;

  // ---- Features
  const features: ReportFeature[] = e.features.map((f) => {
    const page = f.pageRef as { path?: string } | null;
    return {
      name: f.name,
      description: f.description,
      page: page?.path ?? null,
      models: f.models,
      status: f.status,
      routes: f.endpoints.map((r) => ({ method: r.method, path: r.path, status: r.status })),
    };
  });

  // ---- API results: the feature map's rows when it ran, else the API stage's own results.
  const stored = new Map((api?.routes ?? []).map((r) => [`${r.method} ${r.path}`, r]));
  const traces = (method: string, path: string) =>
    isEvaluator
      ? (stored.get(`${method} ${path}`)?.cases ?? []).map((c) => ({
          index: c.trace,
          kind: c.kind,
          status: c.status,
        }))
      : [];
  const STATUS = { pass: 'passed', fail: 'failed', not_executed: 'not_executed' } as const;
  const apiRows: ReportApiRow[] = e.endpoints.length
    ? e.endpoints.map((r) => ({
        method: r.method,
        path: r.path,
        status: r.status,
        detail: isEvaluator && r.statusDetail ? maskText(r.statusDetail) : null,
        latencyMs: r.latencyMs,
        traces: traces(r.method, r.path),
      }))
    : (api?.routes ?? []).map((r) => ({
        method: r.method,
        path: r.path,
        status: STATUS[r.status],
        detail: isEvaluator && r.reason ? maskText(r.reason) : null,
        latencyMs: r.latencyMs,
        traces: traces(r.method, r.path),
      }));

  // ---- Findings
  const findings = e.findings.map((f) => ({
    raw: f,
    view: toFinding(f, evidence, isEvaluator),
  }));
  const issues = findings
    .filter((f) => isScored({ category: f.raw.category as never, module: f.raw.module as never }))
    .map((f) => f.view)
    .sort(bySeverity);
  const qualityFindings = findings
    .filter((f) => !isScored({ category: f.raw.category as never, module: f.raw.module as never }))
    .map((f) => f.view)
    .sort(bySeverity);

  const similarity = review?.similarity;
  const quality: ReportQuality | null =
    staticReport || review || qualityFindings.length
      ? {
          metrics: Object.entries(staticReport?.metrics ?? {})
            .filter((m): m is [string, number] => typeof m[1] === 'number')
            .map(([key, value]) => ({ label: metricLabel(key), value })),
          findings: qualityFindings,
          reviewNote:
            review?.review && review.review.status !== 'completed'
              ? (review.review.reason ?? null)
              : null,
          similarity:
            isStudent || !similarity
              ? null
              : 'skipped' in similarity
                ? { matches: [], note: similarity.skipped }
                : {
                    matches: similarity.matches.map((m) => ({
                      name: m.name,
                      similarity: m.similarity,
                    })),
                    note: similarity.matches.length
                      ? null
                      : similarity.closest
                        ? `Closest common project: ${similarity.closest.name}, ${Math.round(
                            similarity.closest.similarity * 100,
                          )}%`
                        : null,
                  },
        }
      : null;

  // ---- Viva: questions and answers stay with the evaluator.
  const session = e.vivaSessions.find((x) => x.status !== 'cancelled') ?? null;
  const graded = e.vivaQuestions.filter((q) => q.grade !== null);
  const allGraded = !!e.vivaQuestions.length && graded.length === e.vivaQuestions.length;
  const percent =
    session && allGraded
      ? Math.round((graded.reduce((sum, q) => sum + q.grade!, 0) / graded.length) * 1000) / 10
      : null;
  const viva: ReportViva | null =
    e.vivaQuestions.length || session
      ? {
          status: isStudent && session?.status !== 'graded' ? null : (session?.status ?? null),
          questionCount: e.vivaQuestions.length,
          answered: isEvaluator
            ? e.vivaQuestions.filter((q) => (q.studentAnswer ?? '').trim()).length
            : null,
          percent: isStudent && session?.status !== 'graded' ? null : percent,
          questions: isEvaluator
            ? e.vivaQuestions.map((q) => ({
                id: q.id,
                position: q.position,
                kind: q.kind,
                difficulty: q.difficulty,
                question: q.question,
                context: q.context,
                file: (q.codeRef as { file?: string } | null)?.file ?? null,
                expectedAnswer: q.expectedAnswer,
                studentAnswer: q.studentAnswer,
                grade: q.grade,
                verdict: q.aiVerdict,
                feedback: q.aiFeedback,
                overridden: q.overrideGrade !== null,
              }))
            : [],
        }
      : null;

  // ---- Verdict
  const adjusted = categories.some((c) => c.adjusted);
  const run_ = runResult ? RUN_LABELS[runResult] : null;
  const bandLabel = scores?.bandLabel ?? null;
  // Ingest stopped the pipeline: every later stage carries the same reason.
  const stop = statuses.static_analysis;
  const unsupported =
    stop?.status === 'skipped' && stop.reason.startsWith(UNSUPPORTED_STACK_REASON)
      ? stop.reason.slice(UNSUPPORTED_STACK_REASON.length)
      : null;
  const headline =
    e.status === 'queued'
      ? 'Queued'
      : e.status === 'running'
        ? 'Evaluating'
        : e.status === 'cancelled'
          ? 'Cancelled'
          : unsupported
            ? 'Not supported'
            : e.status === 'failed' && !scores
              ? 'Evaluation incomplete'
              : [run_ ?? 'Finished', bandLabel].filter(Boolean).join(' · ');

  const tested = apiRows.filter((r) => r.status !== 'not_executed');
  const worked = tested.filter((r) => r.status === 'passed').length;
  const firstCause = causes[0]?.detail;
  const verdictSummary =
    e.status === 'queued'
      ? 'Waiting for a free sandbox. Nothing has run yet.'
      : e.status === 'running'
        ? 'Sections appear here as each stage finishes.'
        : unsupported
          ? `CodeLens v1 evaluates MERN projects. ${maskText(unsupported)}`
          : e.status === 'failed' && !scores
            ? 'The run stopped early. Finished stages are kept, so it can resume.'
            : runResult === 'failed'
              ? firstCause
                ? `The project didn't run: ${firstCause}`
                : "The project didn't run."
              : tested.length
                ? `${worked} of ${tested.length} tested routes work.`
                : 'No routes could be tested.';

  return {
    audience,
    id: e.id,
    header: {
      submitterName: e.submission.submitterName,
      repoUrl: e.submission.repoUrl,
      branch: e.submission.branch,
      commitSha: e.submission.commitSha,
      source: e.submission.source,
      createdAt: e.createdAt.toISOString(),
      finishedAt: e.finishedAt?.toISOString() ?? null,
      durationMs:
        e.startedAt && e.finishedAt ? e.finishedAt.getTime() - e.startedAt.getTime() : null,
      rerunOf: isEvaluator ? e.rerunOfId : null,
      status: e.status,
    },
    verdict: {
      headline,
      summary: verdictSummary,
      runResult,
      total: scores?.total ?? null,
      band: scores?.band ?? null,
      bandLabel,
      tierLabel: tier ? TIER_LABELS[tier] : null,
      redFlags: (summary?.redFlags ?? []).map((f) => ({
        kind: f.kind,
        title: maskText(f.title),
        findingId: f.findingId,
      })),
      adjusted,
    },
    stages: STAGES.map((name) => ({ name, state: stageState(statuses[name]) })),
    sections: {
      scores: { ...state('scores'), data: scores },
      run: { ...state('run'), data: runData },
      architecture: { ...state('architecture'), data: architecture },
      features: { ...state('features'), data: features },
      api: { ...state('api'), data: apiRows },
      issues: { ...state('issues'), data: issues },
      quality: { ...state('quality'), data: quality },
      viva: { ...state('viva'), data: viva },
    },
  };
}
