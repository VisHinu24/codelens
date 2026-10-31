// Static analysers (project detection, AST extraction, lint/security tools) arrive in Phases 2–3.
// Each analyser takes a checked-out project directory and contributes to the ProjectManifest.
import type { ProjectManifest } from '@codelens/shared';

export type AnalyzerContext = { projectDir: string };

export type Analyzer = (
  ctx: AnalyzerContext,
  manifest: Partial<ProjectManifest>,
) => Promise<Partial<ProjectManifest>>;
