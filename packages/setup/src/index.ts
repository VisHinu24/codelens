export {
  classifyFailure,
  FAILURE_TEXT,
  NODE_MIGHT_FIX,
  STOPS_LADDER,
  type FailureCategory,
} from './classify';
export { setupFindings } from './findings';
export {
  nodeAlternatives,
  requiredNodeFromLogs,
  runInstall,
  type InstallAttempt,
  type RunInstallOptions,
  type SetupFix,
  type SetupFixer,
  type SetupResult,
  type TargetResult,
} from './ladder';
export {
  INSTALL_ENV,
  planInstall,
  stepsFor,
  type InstallTarget,
  type Rung,
  type Step,
} from './plan';
