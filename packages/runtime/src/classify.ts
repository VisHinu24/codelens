/**
 * Run classification (M4): Running / Partially running / Failed, with a root-cause category for
 * every part that didn't run, and crash details (error line + stack) pulled from the logs.
 */

export type RunStatus = 'running' | 'partial' | 'failed';
export const STATUS_LABELS: Record<RunStatus, string> = {
  running: 'Running',
  partial: 'Partially running',
  failed: 'Failed',
};

export const ROOT_CAUSES = {
  install_failed: "The project's dependencies could not be installed",
  no_backend: 'No backend was found',
  no_entry: 'No backend entry file or start command was found',
  missing_module: 'A module the code imports is missing',
  module_system: 'ES module / CommonJS mix-up',
  syntax_error: 'Syntax error in the code',
  build_required: 'Needs a build or code-generation step that did not run',
  missing_config: 'A required setting or config file is missing',
  database: 'Database connection failed',
  external_service: 'Needs a service the sandbox does not provide (e.g. Redis, Kafka)',
  port_in_use: 'Port already in use',
  node_version: 'Needs a different Node.js version',
  sandbox_limit: 'Hit a sandbox limit (memory, processes, time)',
  runtime_error: 'Crashed with an error at startup',
  exited_cleanly: 'The process ended without starting a server',
  exited_silently: 'Exited with an error code and no error message',
  crashed_after_start: 'Started, then crashed within the first 60 s',
  stopped_answering: 'Started, then stopped answering HTTP within the first 60 s',
  no_http: 'Never answered HTTP within the time limit',
  harness_only: "The server's own startup is broken; routes only ran in the CodeLens harness",
  no_frontend_script: 'No way to start or build the frontend was found',
  frontend_build_failed: 'The frontend build failed',
  frontend_no_html: 'The frontend server answered, but not with an HTML page',
  unknown: 'Unknown',
} as const;
export type RootCauseCategory = keyof typeof ROOT_CAUSES;

export type RootCause = {
  part: 'setup' | 'backend' | 'frontend';
  category: RootCauseCategory;
  /** One line, e.g. the error message. */
  detail: string;
};

export type Crash = {
  /** The error line, e.g. "TypeError: Cannot read properties of undefined (reading 'x')". */
  message: string | null;
  /** `at ...` lines after it (at most 15). */
  stack: string[];
  /** Last lines of output, for crashes without an error line. */
  tail: string[];
};

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const ERROR_LINE = [
  /^(?:Uncaught\s+)?(?:\[?\w*(?:Error|Exception)\]?(?: \[\w+\])?|Error \[\w+\]):\s*.+/,
  /Cannot find module|Cannot use import statement|SyntaxError|ReferenceError|TypeError|is not defined|EADDRINUSE|ECONNREFUSED|MongooseServerSelectionError|MongoNetworkError|ERR_[A-Z_]+/,
  /\b(error|failed|fatal)\b/i,
];

/** The error line, its stack and the last lines of a crash log. Null when the log is empty. */
export function extractCrash(log: string): Crash | null {
  const lines = log.replace(ANSI, '').split(/\r?\n/);
  const trimmed = lines.map((l) => l.trim());
  const tail = trimmed.filter(Boolean).slice(-12);
  if (!tail.length) return null;
  let idx = -1;
  for (const re of ERROR_LINE) {
    // The last matching error: earlier ones are often warnings the app survived.
    for (let i = trimmed.length - 1; i >= 0; i--) {
      const l = trimmed[i]!;
      if (re.test(l) && !l.startsWith('at ') && !l.startsWith('[codelens]')) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) break;
  }
  if (idx < 0) return { message: null, stack: [], tail };
  const stack: string[] = [];
  for (let i = idx + 1; i < trimmed.length && stack.length < 15; i++) {
    const l = trimmed[i]!;
    if (l.startsWith('at ')) stack.push(l);
    else if (stack.length) break;
  }
  return { message: trimmed[idx]!.slice(0, 400), stack, tail };
}

const RULES: Array<[RootCauseCategory, RegExp]> = [
  ['sandbox_limit', /JavaScript heap out of memory|ENOMEM|Allocation failed|EAGAIN.*spawn/i],
  [
    'build_required',
    /@prisma\/client did not initialize|prisma generate|Cannot find module '(@prisma\/client|\.prisma[^']*)'|Cannot find module '[^']*\/(dist|build|lib|out)\/[^']*'|ENOENT[^\n]*\/(dist|build)\//,
  ],
  [
    'module_system',
    /Cannot use import statement outside a module|ERR_REQUIRE_ESM|does not provide an export named|Unexpected token 'export'|require is not defined in ES module|ERR_UNKNOWN_FILE_EXTENSION|exports is not defined in ES module|Must use import to load ES Module/,
  ],
  [
    'missing_module',
    /Cannot find module|ERR_MODULE_NOT_FOUND|Cannot find package|MODULE_NOT_FOUND/,
  ],
  ['syntax_error', /SyntaxError/],
  ['port_in_use', /EADDRINUSE/],
  [
    'node_version',
    /native WebSocket not found|requires? Node(\.js)? (version )?(>=?|v)?\s*\d|Unsupported engine|ERR_OSSL_EVP_UNSUPPORTED|digital envelope routines|is not a function[^\n]*(structuredClone|toSorted|findLast)|navigator is not defined|File is not defined/i,
  ],
  [
    'database',
    /Mongo(ose)?ServerSelectionError|MongoNetworkError|MongoParseError|MongoServerError|connect ECONNREFUSED[^\n]*:27017|Authentication failed|MongoTimeoutError/,
  ],
  [
    'external_service',
    /ECONNREFUSED|ENOTFOUND|getaddrinfo|EAI_AGAIN|redis|kafka|amqp|rabbitmq|ETIMEDOUT|socket hang up/i,
  ],
  [
    'missing_config',
    /Configuration property "[^"]+" is not defined|(must|should) be (set|defined|provided)|missing (required )?(env|environment|config)|is required|not configured|undefined (secret|key)|secretOrPrivateKey|ENOENT[^\n]*(config|\.env|\.json|\.pem|\.key)/i,
  ],
  ['runtime_error', /\b\w*Error\b|\bException\b/],
];

/** Root-cause category from a crash log and how the process ended. */
export function categorize(
  log: string,
  how: { outcome: 'exited' | 'timeout' | 'up'; exitCode?: number | null; killed?: boolean },
): { category: RootCauseCategory; detail: string } {
  const crash = extractCrash(log);
  if (how.killed)
    return { category: 'sandbox_limit', detail: crash?.message ?? 'The sandbox was stopped.' };
  const text = log.replace(ANSI, '');
  const focus = crash?.message ? `${crash.message}\n${text.slice(-4000)}` : text.slice(-4000);
  if (crash?.message) {
    for (const [category, re] of RULES)
      if (re.test(crash.message)) return { category, detail: crash.message };
  }
  for (const [category, re] of RULES) {
    if (category === 'runtime_error') continue;
    if (re.test(focus)) {
      const line = text
        .split('\n')
        .find((l) => re.test(l))
        ?.trim();
      return { category, detail: (line ?? crash?.message ?? '').slice(0, 400) };
    }
  }
  if (how.outcome === 'timeout')
    return {
      category: 'no_http',
      detail: crash?.message ?? 'No HTTP answer within the time limit.',
    };
  if (crash?.message) return { category: 'runtime_error', detail: crash.message };
  if (how.exitCode === 0)
    return { category: 'exited_cleanly', detail: crash?.tail.at(-1) ?? 'Exited with code 0.' };
  return {
    category: 'exited_silently',
    detail: crash?.tail.at(-1) ?? `Exited with code ${how.exitCode ?? '?'} and no output.`,
  };
}

export type PartHealth = {
  /** Answered at first, and was still alive and answering at the end of the 60 s window. */
  ok: boolean;
  /** Time from start to the final check. */
  watchedMs: number;
  alive: boolean;
  answering: boolean;
  status?: number | null;
  exitCode?: number | null;
  crash?: Crash | null;
};

/**
 * Running: the backend booted for real (Tier 1–2) and stayed healthy, and the frontend serves
 * HTML (when the project has one). Partially running: at least one part is up (including a
 * backend served only by the harness). Failed: nothing is up.
 */
export function classify(input: {
  backendTier: 1 | 2 | 3 | 4 | null;
  backendHealthy: boolean;
  hasFrontend: boolean;
  frontendHealthy: boolean;
}): RunStatus {
  const realBackend = input.backendHealthy && (input.backendTier === 1 || input.backendTier === 2);
  if (realBackend && (!input.hasFrontend || input.frontendHealthy)) return 'running';
  if (input.backendHealthy || input.frontendHealthy) return 'partial';
  return 'failed';
}
