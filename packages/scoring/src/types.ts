/**
 * What the scoring engine reads: earlier stages' outputs as plain data (no storage, no DB).
 * The types are the slices of each stage's stored JSON that scoring needs, so the worker can
 * pass the parsed artefacts straight in.
 */
import type {
  FindingCategory,
  PipelineModule,
  ProjectManifest,
  ScoreCategory,
  Severity,
} from '@codelens/shared';
import type { ArchitectureFacts } from '@codelens/understanding';

/** setup/result.json */
export type SetupSummary = {
  ok: boolean;
  targets: Array<{ dir: string; ok: boolean; rung?: string; lockfile: string | null }>;
  fixes: Array<{ target: string; source: 'ai' | 'rule'; worked: boolean; description: string }>;
};

/** runtime/run.json */
export type RunSummary = {
  status: 'running' | 'partial' | 'failed';
  label: string;
  causes: Array<{ part: string; category: string; detail: string }>;
  boot: { tier: 1 | 2 | 3 | 4; label: string; reason?: string };
  backend: { health: { ok: boolean } | null };
  frontend: { health: { ok: boolean } | null } | null;
};

/** One route's API test (api/result.json `routes[]`), as much as scoring reads. */
export type ApiRouteSummary = {
  routeId: string;
  method: string;
  path: string;
  status: 'pass' | 'fail' | 'not_executed';
  reason: string;
  /** The valid request and the deliberately bad ones (no token, missing field, wrong type...). */
  cases: ReadonlyArray<{ kind: string; outcome: string }>;
  issues: ReadonlyArray<{ kind: string; case: string }>;
};

/** api/result.json */
export type ApiSummary = {
  executed: boolean;
  reason?: string;
  summary: { routes: number; pass: number; fail: number; notExecuted: number };
  /** Per-route results; without them (older results) scoring falls back to the summary. */
  routes?: readonly ApiRouteSummary[];
};

/** The parts of static/report.json scoring uses. */
export type StaticSummary = {
  metrics: { largeFiles: number };
  readme: {
    file: string | null;
    hasInstallSteps: boolean;
    hasRunSteps: boolean;
    mentionsEnv: boolean;
    hasEnvExample: boolean;
    envDocumented: number;
    envTotal: number;
  };
};

/** A finding row as stored (Postgres id, so the report can link to it). */
export type ScoringFinding = {
  id: string;
  module: PipelineModule;
  category: FindingCategory;
  severity: Severity;
  title: string;
  ruleId?: string | null;
  source: 'deterministic' | 'ai';
};

export type ScoringInput = {
  manifest: ProjectManifest;
  static: StaticSummary | null;
  /** Layer groups from M6's architecture facts (ai/understanding.json, or recomputed). */
  architecture: Pick<ArchitectureFacts, 'layers'> | null;
  setup: SetupSummary | null;
  run: RunSummary | null;
  api: ApiSummary | null;
  /** Feature map; with `routeIds`, a feature's status is worked out again from its routes. */
  features: ReadonlyArray<{
    name: string;
    status: 'worked' | 'failed' | 'not_tested';
    routeIds?: readonly string[];
  }>;
  findings: readonly ScoringFinding[];
  /** Object-storage keys of the artefacts each category reads, for evidence links. */
  artefacts: Partial<Record<'manifest' | 'static' | 'setup' | 'run' | 'api', string>>;
};

/** One term of a category's formula: earned points out of the most it could earn. */
export type ScorePart = { label: string; points: number; max: number; detail: string };

export type EvidenceLink =
  | { kind: 'finding'; findingId: string; title: string; severity: Severity }
  | { kind: 'artefact'; key: string; label: string }
  | { kind: 'viva'; sessionId: string; label: string };

/** One category's raw score (0-100), and everything needed to explain it. */
export type CategoryResult = {
  category: ScoreCategory;
  /** False when the category doesn't apply (no viva run): excluded and the weights rescaled. */
  applicable: boolean;
  /** 0-100 after gates; 0 when not applicable. */
  raw: number;
  /** Where the number comes from: computed from the run, AI-graded (viva), or the evaluator. */
  source: 'deterministic' | 'ai' | 'evaluator';
  /** Raw metrics, label → value. */
  metrics: Record<string, number | string | boolean | null>;
  /** Positive terms; raw = sum(points) / sum(max) * 100 - deductions (when not gated). */
  parts: ScorePart[];
  deductions: Array<{ label: string; points: number; detail: string }>;
  /** The formula in words. */
  formula: string;
  /** A hard gate that changed the raw score, e.g. the not-running cap. */
  gate: string | null;
  /** Why it isn't applicable. */
  reason: string | null;
  evidence: EvidenceLink[];
};
