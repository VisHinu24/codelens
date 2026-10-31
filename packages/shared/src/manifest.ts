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
  z.object({ type: z.literal('zip'), fileName: z.string(), commitSha: z.string().optional() }),
]);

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
  middleware: z.array(z.string()),
  handler: SourceRefSchema,
});

export const ModelFieldSchema = z.object({
  name: z.string(),
  type: z.string(),
  required: z.boolean(),
  unique: z.boolean().default(false),
  ref: z.string().optional(),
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
  location: SourceRefSchema,
});

export const MANIFEST_SCHEMA_VERSION = 1;

/** Output of M1 + M2, consumed by every later stage. */
export const ProjectManifestSchema = z.object({
  schemaVersion: z.literal(MANIFEST_SCHEMA_VERSION),
  source: SubmissionSourceSchema,
  supported: z.boolean(),
  /** Why the project is out of V1 scope; empty when `supported`. */
  unsupportedReasons: z.array(z.string()),
  layout: LayoutSchema,
  packageManager: z.object({ name: PackageManagerSchema, lockfile: z.string().optional() }),
  node: z.object({
    version: NodeVersionSchema,
    source: z.enum(['engines', 'nvmrc', 'lockfile_age', 'default']),
  }),
  packages: z.array(PackageInfoSchema),
  frontend: z
    .object({ dir: z.string(), tool: z.enum(FRONTEND_TOOLS), language: LanguageSchema })
    .optional(),
  backend: z
    .object({
      dir: z.string(),
      entryFile: z.string(),
      language: LanguageSchema,
      mongo: z.enum(['mongoose', 'native', 'none']),
    })
    .optional(),
  envVars: z.array(EnvVarSchema),
  routes: z.array(RouteSchema),
  models: z.array(ModelSchema),
  pages: z.array(PageSchema),
});
export type ProjectManifest = z.infer<typeof ProjectManifestSchema>;
