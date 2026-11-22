/** What M6 reads: earlier stages' outputs, passed in as plain data (no storage, no sandbox). */
import type { Evidence, ProjectManifest } from '@codelens/shared';

export type FunctionInfo = {
  file: string;
  name: string;
  line: number;
  lines: number;
  complexity: number;
};

export type RouteRunStatus = 'pass' | 'fail' | 'not_executed';

/** One route's API test result (M5), reduced to what the feature map shows. */
export type RouteRun = {
  routeId: string;
  status: RouteRunStatus;
  reason: string;
  latencyMs: number | null;
};

export type UnderstandingInput = {
  manifest: ProjectManifest;
  /** File → files it imports (static analysis). */
  importGraph: Readonly<Record<string, readonly string[]>>;
  functions: readonly FunctionInfo[];
  /** Line count of every project file. */
  lineCounts: ReadonlyMap<string, number>;
  /** Route id → the model its handler uses (from the API test plan), when known. */
  routeModels?: Readonly<Record<string, string | null>>;
  /** Route id → role the API plan gave it (register / login / logout). */
  routeRoles?: Readonly<Record<string, 'register' | 'login' | 'logout' | null>>;
  /** M5 results; without them every feature is "not tested". */
  routeRuns?: readonly RouteRun[];
  /**
   * Source text of frontend files, used to tell which functions of a shared module (Redux
   * actions, API services) a page actually uses. Optional: without it, links are per file.
   */
  fileText?: (file: string) => string | undefined;
  /** Evidence from earlier stages, which AI claims may cite. */
  evidence?: readonly Evidence[];
};
