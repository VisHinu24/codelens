/** What M7 reads: earlier stages' outputs as plain data. */
import type { Finding, ProjectManifest } from '@codelens/shared';
import type { FunctionInfo } from '@codelens/understanding';

export type ReviewInput = {
  manifest: ProjectManifest;
  functions: readonly FunctionInfo[];
  /** File → files it imports. */
  importGraph: Readonly<Record<string, readonly string[]>>;
  lineCounts: ReadonlyMap<string, number>;
  /** Source text of project files (the review reads the code itself). */
  fileText: (file: string) => string | undefined;
  /** M2 findings, so the review doesn't repeat what static analysis already reported. */
  staticFindings?: readonly Finding[];
  /** Evidence behind `staticFindings`, to see which file each one is about. */
  staticEvidence?: ReadonlyArray<{
    id: string;
    kind: string;
    ref?: { file: string; line?: number };
  }>;
};
