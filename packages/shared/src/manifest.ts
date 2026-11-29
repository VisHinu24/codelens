import { z } from 'zod';
import { SourceRefSchema } from './common';

/** The four supported MERN layouts (PRD "Supported project layouts"), plus `unknown`. */
export const LAYOUTS = [
  'split_folders',
  'root_server_nested_client',
  'workspaces',
  'single_package',
  'unknown',
] as const;
export const LayoutSchema = z.enum(LAYOUTS);
export type Layout = z.infer<typeof LayoutSchema>;

export const PACKAGE_MANAGERS = ['npm', 'yarn_classic', 'yarn_berry', 'pnpm'] as const;
export const PackageManagerSchema = z.enum(PACKAGE_MANAGERS);
export type PackageManager = z.infer<typeof PackageManagerSchema>;

export const NODE_VERSIONS = ['16', '18', '20', '22'] as const;
export const NodeVersionSchema = z.enum(NODE_VERSIONS);

export const FRONTEND_TOOLS = ['cra', 'vite', 'webpack', 'unknown'] as const;
export const LanguageSchema = z.enum(['js', 'ts']);

export const ENV_VAR_TYPES = [
  'mongo_uri',
  'secret',
  'port',
  'url',
  'boolean',
  'number',
  'email',
  'string',
] as const;

export const SubmissionSourceSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('url'),
    repoUrl: z.url(),
    branch: z.string().optional(),
    commitSha: z.string().optional(),
  }),
  z.object({
    type: z.literal('zip'),
    fileName: z.string().optional(),
    commitSha: z.string().optional(),
  }),
]);

/** P1 git history signals. Informational only: they never decide a score on their own. */
export const GIT_FLAGS = ['single_commit', 'bulk_commit', 'last_minute'] as const;
export const GitSignalsSchema = z.object({
  commitCount: z.number().int().nonnegative(),
  /** Distinct authors by email. Names only; emails are not stored. */
  authorCount: z.number().int().nonnegative(),
  topAuthors: z.array(z.object({ name: z.string(), commits: z.number().int().positive() })),
  firstCommitAt: z.iso.datetime(),
  lastCommitAt: z.iso.datetime(),
  spanDays: z.number().nonnegative(),
  /** Lines added, excluding lockfiles and node_modules. */
  totalInsertions: z.number().int().nonnegative(),
  /** Share of all insertions in the single biggest commit (0–1). */
  largestCommitShare: z.number().min(0).max(1),
  /** Share of all insertions made in the final 24 hours of history (0–1). */
  lastDayShare: z.number().min(0).max(1),
  flags: z.array(z.enum(GIT_FLAGS)),
  /** True when history was longer than the analysed window. */
  truncated: z.boolean(),
});
export type GitSignals = z.infer<typeof GitSignalsSchema>;

export const PackageInfoSchema = z.object({
  /** Directory relative to repo root; `.` for the root package. */
  dir: z.string(),
  name: z.string().optional(),
  role: z.enum(['frontend', 'backend', 'shared', 'root', 'unknown']),
  scripts: z.record(z.string(), z.string()).default({}),
  dependencies: z.array(z.string()).default([]),
  devDependencies: z.array(z.string()).default([]),
});

export const EnvVarSchema = z.object({
  key: z.string().min(1),
  inferredType: z.enum(ENV_VAR_TYPES),
  /** Where the key was found: code reads, `.env.example`, README, config files. */
  sources: z.array(SourceRefSchema),
  documented: z.boolean(),
  /** Which side of the app reads it. */
  scope: z.enum(['backend', 'frontend', 'both', 'unknown']).default('unknown'),
});

export const HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'HEAD',
  'ALL',
] as const;

export const RouteSchema = z.object({
  id: z.string().min(1),
  method: z.enum(HTTP_METHODS),
  /** Full path after resolving `app.use(prefix, router)` mounts. */
  path: z.string().startsWith('/'),
  /** Route-, router- and mount-level middleware, in the order Express runs it. */
  middleware: z.array(z.string()),
  /** Where the handler function is defined (falls back to the route line when unresolved). */
  handler: SourceRefSchema,
  /** Where the route itself is declared (`router.get(...)`). */
  declaredAt: SourceRefSchema,
  /** False when the router is never mounted on an app we could find. */
  mounted: z.boolean().default(true),
});
export type Route = z.infer<typeof RouteSchema>;

export const ModelFieldSchema = z.object({
  name: z.string(),
  type: z.string(),
  required: z.boolean(),
  unique: z.boolean().default(false),
  ref: z.string().optional(),
  /** Literal `enum` values, when the schema lists them. */
  enum: z.array(z.string()).optional(),
  validators: z.array(z.string()).default([]),
});

export const ModelSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  fields: z.array(ModelFieldSchema),
  location: SourceRefSchema,
});

export const PageSchema = z.object({
  id: z.string().min(1),
  /** React Router path, e.g. `/products/:id`. */
  path: z.string(),
  component: z.string(),
  /** File that defines the component, when it could be resolved. */
  componentFile: z.string().optional(),
  location: SourceRefSchema,
});

/** A fetch/axios call in the frontend and the backend route it maps to. */
export const ApiCallSchema = z.object({
  id: z.string().min(1),
  method: z.enum(HTTP_METHODS),
  /** Normalised path with `:param` for dynamic parts, e.g. `/api/posts/:param`. */
  path: z.string(),
  /** True when the base URL couldn't be resolved, so only the path's tail is known. */
  partial: z.boolean().default(false),
  location: SourceRefSchema,
  /** Matched backend route id, or null when nothing in the backend matches. */
  routeId: z.string().nullable(),
  /**
   * Names other files use to make this call when it isn't a plain function around it, e.g. an
   * RTK Query endpoint's hooks (`useLoginMutation`). Older manifests have none.
   */
  callers: z.array(z.string()).optional(),
});
export type ApiCall = z.infer<typeof ApiCallSchema>;

export const ComponentSchema = z.object({ name: z.string(), location: SourceRefSchema });

export const TestInfoSchema = z.object({
  frameworks: z.array(z.string()),
  testFiles: z.array(z.string()),
  /** `it(...)` / `test(...)` calls found. */
  testCases: z.number().int().nonnegative(),
  /** Tests run after install, inside the sandbox (later phase). */
  ran: z.boolean().default(false),
});

export const MANIFEST_SCHEMA_VERSION = 1;

/** Output of M1 + M2, consumed by every later stage. */
export const ProjectManifestSchema = z.object({
  schemaVersion: z.literal(MANIFEST_SCHEMA_VERSION),
  source: SubmissionSourceSchema,
  supported: z.boolean(),
  /** Directory the MERN project lives in (relative to repo root; `.` when at the root). */
  rootDir: z.string(),
  /** Why the project is out of V1 scope; empty when `supported`. */
  unsupportedReasons: z.array(z.string()),
  layout: LayoutSchema,
  packageManager: z.object({
    name: PackageManagerSchema,
    lockfile: z.string().optional(),
    source: z.enum(['package_manager_field', 'lockfile', 'default']),
  }),
  node: z.object({
    version: NodeVersionSchema,
    source: z.enum(['nvmrc', 'engines', 'lockfile_age', 'default']),
    /** What the project asked for, e.g. `>=14` or `v18.17.0`. */
    requested: z.string().optional(),
  }),
  packages: z.array(PackageInfoSchema),
  frontend: z
    .object({ dir: z.string(), tool: z.enum(FRONTEND_TOOLS), language: LanguageSchema })
    .optional(),
  backend: z
    .object({
      dir: z.string(),
      /** Null when no entry file could be found. */
      entryFile: z.string().nullable(),
      language: LanguageSchema,
      mongo: z.enum(['mongoose', 'native', 'none']),
    })
    .optional(),
  /** Size after excluding node_modules and .git. */
  stats: z.object({
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    /** Ignored folders that were present, e.g. a committed `node_modules`. */
    ignoredDirs: z.array(z.string()),
  }),
  git: GitSignalsSchema.optional(),
  /** Non-fatal observations from detection, e.g. "two lockfile types found". */
  notes: z.array(z.string()),
  envVars: z.array(EnvVarSchema),
  routes: z.array(RouteSchema),
  apiCalls: z.array(ApiCallSchema).default([]),
  components: z.array(ComponentSchema).default([]),
  tests: TestInfoSchema.optional(),
  models: z.array(ModelSchema),
  pages: z.array(PageSchema),
});
export type ProjectManifest = z.infer<typeof ProjectManifestSchema>;

/** Every dependency and devDependency name across the project's package.json files. */
export const allDependencies = (manifest: Pick<ProjectManifest, 'packages'>) =>
  new Set(manifest.packages.flatMap((p) => [...p.dependencies, ...p.devDependencies]));
