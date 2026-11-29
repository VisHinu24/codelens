/** The report's read model: what the page, PDF and shared views all show. */
import { z } from 'zod';
import type { RunResultValue } from './api';
import type { ScoreCategory, Severity } from './finding';
import type { StageName } from './stage';

export const REPORT_AUDIENCES = ['evaluator', 'reviewer', 'student'] as const;
export const ReportAudienceSchema = z.enum(REPORT_AUDIENCES);
export type ReportAudience = z.infer<typeof ReportAudienceSchema>;

export const CATEGORY_LABELS: Record<ScoreCategory, string> = {
  runnability: 'Runnability and setup',
  functionality: 'Functionality',
  architecture: 'Architecture and design',
  security: 'Security',
  engineering: 'Engineering practices',
  understanding: 'Understanding (viva)',
};

export const TIER_LABELS: Record<1 | 2 | 3 | 4, string> = {
  1: 'Verified',
  2: 'Verified (mocked services)',
  3: 'Verified in harness',
  4: 'Not executed',
};

export type SectionState = 'completed' | 'skipped' | 'failed' | 'running' | 'pending';
export type ReportSection<T> = { state: SectionState; reason: string | null; data: T | null };

/** A citation. `id` is set only where the audience may open the evidence itself. */
export type EvidenceRef = {
  id: string | null;
  kind: 'file' | 'log' | 'api_trace' | 'tool';
  label: string;
};

export type ReportFinding = {
  id: string;
  severity: Severity;
  title: string;
  /** Evaluator only: details can describe how to exploit the problem. */
  detail: string | null;
  source: 'deterministic' | 'ai';
  category: string;
  evidence: EvidenceRef[];
};

export type ReportCategory = {
  category: ScoreCategory;
  label: string;
  raw: number;
  effectiveRaw: number;
  included: boolean;
  source: string;
  weight: number;
  weighted: number;
  adjusted: boolean;
  /** Evaluator and reviewer only. */
  overrideNote: string | null;
  formula: string;
  parts: Array<{ label: string; points: number; max: number; detail: string }>;
  deductions: Array<{ label: string; points: number; detail: string }>;
  gate: string | null;
  reason: string | null;
  findingIds: string[];
};

export type ReportScores = {
  total: number;
  band: string;
  bandLabel: string;
  rubric: { name: string; version: number };
  deterministicShare: number | null;
  excluded: Array<{ category: string; reason: string }>;
  categories: ReportCategory[];
};

export type ReportRun = {
  status: RunResultValue | null;
  label: string | null;
  tier: 1 | 2 | 3 | 4 | null;
  tierLabel: string | null;
  causes: Array<{ part: string; category: string; detail: string }>;
  install: { ok: boolean; node: string | null; packages: number; installed: number } | null;
  backend: { ok: boolean } | null;
  frontend: { ok: boolean; mode: string | null } | null;
  /** Evaluator only. Evaluator-supplied values are never included. */
  env: Array<{ key: string; type: string; origin: string; value: string | null }>;
  mocks: Array<{
    service: string;
    count: number;
    /** Evaluator only. */
    host: string | null;
    method: string | null;
    path: string | null;
  }>;
};

export type ReportArchitecture = {
  summary: Array<{ statement: string; refs: string[] }>;
  summaryNote: string | null;
  layout: string | null;
  frontend: string | null;
  backend: string | null;
  sourceFiles: number;
  layers: Array<{ label: string; side: string; files: number }>;
  keyModules: Array<{ file: string; layer: string; importedBy: number }>;
  observations: string[];
  dataFlow: Record<string, number>;
  diagrams: { architecture: string | null; er: string | null };
};

export type ReportFeature = {
  name: string;
  description: string | null;
  page: string | null;
  models: string[];
  status: 'worked' | 'failed' | 'not_tested';
  routes: Array<{ method: string; path: string; status: string }>;
};

export type ReportApiRow = {
  method: string;
  path: string;
  status: 'passed' | 'failed' | 'not_executed';
  detail: string | null;
  latencyMs: number | null;
  /** Evaluator only: the requests sent to this route. */
  traces: Array<{ index: number; kind: string; status: number | null }>;
};

export type ReportQuality = {
  metrics: Array<{ label: string; value: number }>;
  findings: ReportFinding[];
  reviewNote: string | null;
  /** Hidden from students. Information only, never a verdict. */
  similarity: { matches: Array<{ name: string; similarity: number }>; note: string | null } | null;
};

export type ReportVivaQuestion = {
  id: string;
  position: number;
  kind: string;
  difficulty: string;
  question: string;
  context: string;
  file: string | null;
  expectedAnswer: string;
  studentAnswer: string | null;
  grade: number | null;
  verdict: string | null;
  feedback: string | null;
  overridden: boolean;
};

export type ReportViva = {
  /** The session's state; null when no live viva was created. */
  status: string | null;
  questionCount: number;
  answered: number | null;
  percent: number | null;
  /** Evaluator only. */
  questions: ReportVivaQuestion[];
};

export type ReportView = {
  audience: ReportAudience;
  id: string;
  header: {
    submitterName: string;
    repoUrl: string | null;
    branch: string | null;
    commitSha: string | null;
    source: 'url' | 'zip';
    createdAt: string;
    finishedAt: string | null;
    durationMs: number | null;
    rerunOf: string | null;
    status: string;
  };
  verdict: {
    headline: string;
    summary: string;
    runResult: RunResultValue | null;
    total: number | null;
    band: string | null;
    bandLabel: string | null;
    tierLabel: string | null;
    redFlags: Array<{ kind: string; title: string; findingId: string }>;
    adjusted: boolean;
  };
  stages: Array<{ name: StageName; state: SectionState }>;
  sections: {
    scores: ReportSection<ReportScores>;
    run: ReportSection<ReportRun>;
    architecture: ReportSection<ReportArchitecture>;
    features: ReportSection<ReportFeature[]>;
    api: ReportSection<ReportApiRow[]>;
    issues: ReportSection<ReportFinding[]>;
    quality: ReportSection<ReportQuality>;
    viva: ReportSection<ReportViva>;
  };
};

/** One evidence item as the panel shows it, with secrets masked. */
export type EvidenceDetail =
  | { kind: 'file'; id: string; label: string; summary: string | null; snippet: string | null }
  | {
      kind: 'log';
      id: string;
      label: string;
      summary: string | null;
      firstLine: number;
      lines: Array<{ number: number; text: string; cited: boolean }>;
    }
  | ({ kind: 'api_trace'; id: string; label: string; summary: string | null } & TraceDetail)
  | {
      kind: 'tool';
      id: string;
      label: string;
      summary: string | null;
      tool: string;
      ruleId: string | null;
    };

export type TraceDetail = {
  case: string;
  request: { method: string; url: string; headers: Record<string, string>; body: string | null };
  response:
    | { error: string; ms: number }
    | { status: number; ms: number; contentType: string; size: number; body: string };
  crashed: boolean;
};
