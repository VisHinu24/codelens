/** Turns an install log into a plain-language failure category (deterministic, no AI). */

export type FailureCategory =
  | 'lockfile_out_of_sync'
  | 'peer_dependency_conflict'
  | 'engine_mismatch'
  | 'package_not_found'
  | 'network_blocked'
  | 'native_build_failed'
  | 'invalid_package_json'
  | 'script_failed'
  | 'out_of_memory'
  | 'timeout'
  | 'sandbox_limit'
  | 'unknown';

// Order matters: the first match wins, most specific first.
const RULES: Array<[FailureCategory, RegExp]> = [
  [
    'invalid_package_json',
    /EJSONPARSE|Unexpected token .* in JSON|ERR_PNPM_JSON_PARSE|Invalid package\.json/i,
  ],
  [
    'lockfile_out_of_sync',
    /can only install packages when your package\.json and package-lock\.json|npm ci.*(lockfile|package-lock)|Your lockfile needs to be updated|lockfile.*(out of date|would have been modified)|ERR_PNPM_OUTDATED_LOCKFILE|YN0028/i,
  ],
  [
    'engine_mismatch',
    /EBADENGINE|engine "node" is incompatible|Unsupported engine|ERR_PNPM_UNSUPPORTED_ENGINE|requires node|ERR_INVALID_THIS/i,
  ],
  [
    'peer_dependency_conflict',
    /ERESOLVE|Conflicting peer dependency|unable to resolve dependency tree|ERR_PNPM_PEER_DEP/i,
  ],
  [
    'package_not_found',
    /\bE404\b|ETARGET|No matching version found|Couldn't find package|ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_FETCH_404|404 Not Found/i,
  ],
  ['out_of_memory', /heap out of memory|ENOMEM|Killed\s*$/im],
  [
    'native_build_failed',
    /gyp ERR!|node-gyp|node-pre-gyp|prebuild-install|make: \*\*\*|g\+\+: |node-sass|binding\.gyp/i,
  ],
  [
    'network_blocked',
    /EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|getaddrinfo|unable to access 'https?:|ls-remote|Could not read from remote repository|unknown git error|ssh: not found|Could not resolve host|ERR_SOCKET_TIMEOUT|Server answered with HTTP \d+ when performing the request/i,
  ],
  [
    'script_failed',
    /ELIFECYCLE|lifecycle script|Command failed|code ELIFECYCLE|postinstall|preinstall|prepare:/i,
  ],
];

export function classifyFailure(
  log: string,
  exitCode: number | null,
  killed?: string,
): FailureCategory {
  if (killed === 'timeout' || killed === 'deadline') return 'timeout';
  if (killed) return 'sandbox_limit';
  // Ignore the echoed command line ("$ pnpm install --frozen-lockfile"); it isn't output.
  const tail = log
    .slice(-60_000)
    .split('\n')
    .filter((l) => !l.startsWith('$ '))
    .join('\n');
  for (const [category, re] of RULES) if (re.test(tail)) return category;
  if (exitCode === 137) return 'out_of_memory';
  return 'unknown';
}

/** Plain-language explanation for the report. */
export const FAILURE_TEXT: Record<FailureCategory, string> = {
  lockfile_out_of_sync:
    "The lockfile doesn't match package.json (it wasn't updated after dependencies changed).",
  peer_dependency_conflict:
    'Two dependencies need incompatible versions of a shared package (peer dependency conflict).',
  engine_mismatch: 'A dependency or the project requires a different Node.js version.',
  package_not_found: "A dependency (or the exact version requested) doesn't exist on npm.",
  network_blocked:
    'Install needed something outside the npm registry (a git dependency or a download in an install script), which the sandbox blocks.',
  native_build_failed:
    'A native module failed to compile (often an old package such as node-sass that needs an older Node).',
  invalid_package_json: 'package.json is not valid JSON.',
  script_failed: "A package's install script failed.",
  out_of_memory: 'The install ran out of memory.',
  timeout: 'The install took too long and was stopped.',
  sandbox_limit: 'The install hit a sandbox limit (memory, processes or disk).',
  unknown: 'The install failed for an unrecognised reason; see the log.',
};

/** Failures where trying another rung of the same ladder can't help. */
export const STOPS_LADDER = new Set<FailureCategory>([
  'package_not_found',
  'invalid_package_json',
  'network_blocked',
  'out_of_memory',
  'sandbox_limit',
  'timeout',
]);

/** Failures a different Node.js version might fix. */
export const NODE_MIGHT_FIX = new Set<FailureCategory>([
  'engine_mismatch',
  'native_build_failed',
  'script_failed',
  'unknown',
]);
