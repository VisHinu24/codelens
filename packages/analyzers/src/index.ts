// Phase 2 (M1): fetch a project safely and detect what it is.
export * from './tree';
export * from './detect';
export { IngestError, type IngestErrorCode } from './ingest/errors';
export { cloneRepo, runGit, type CloneOptions, type CloneResult } from './ingest/git';
export { collectGitSignals, computeSignals, parseGitLog } from './ingest/git-signals';
export { extractZip, safeEntryPath, type ExtractResult } from './ingest/zip';

// Phase 3 (M2): static analysis.
export { analyzeProject, type StaticOptions, type StaticReport, type StaticResult } from './static';
export {
  joinPaths,
  matchRoute,
  routeSegments,
  urlPattern,
  inferEnvType,
  maskSecret,
} from './static';
export { majorsForRange } from './detect/node-version';
