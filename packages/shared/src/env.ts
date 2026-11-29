import { z } from 'zod';

/** The key once published in .env.example: public, so never accepted. */
const PUBLISHED_EXAMPLE_KEY = 'z6x+8kbf7PMA1zbBFO5t12ovJRqwQshbLLL3eIZLemA=';

/** Server-side config shared by the API and worker. Parse `process.env` with it at startup. */
export const ServerEnvSchema = z.object({
  DATABASE_URL: z.string().startsWith('postgresql://'),
  REDIS_URL: z.string().regex(/^rediss?:\/\//, 'Must start with redis:// or rediss://'),
  S3_ENDPOINT: z.url(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  /** BullMQ key prefix; tests use their own so they never touch dev jobs. */
  QUEUE_PREFIX: z.string().min(1).default('codelens'),
  /** Org every request belongs to until auth lands (Phase 15). */
  DEFAULT_ORG_ID: z.string().min(1).default('org_default'),
  /**
   * Encrypts evaluator-supplied .env values at rest (32 bytes, base64). Without it, the API
   * refuses env values. Generate one with `openssl rand -base64 32`.
   */
  ENV_ENCRYPTION_KEY: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'Must be 32 bytes, base64-encoded')
      .refine(
        (v) => v !== PUBLISHED_EXAMPLE_KEY,
        'This key was published in .env.example; generate your own',
      )
      .optional(),
  ),
  /** Wraps the data key of every sealed secret: local (development) or gcp-kms (deployment). */
  KEY_PROVIDER: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['local', 'gcp-kms']).optional(),
  ),
  /** Cloud KMS key: projects/…/locations/…/keyRings/…/cryptoKeys/…, used with gcp-kms. */
  GCP_KMS_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});
export type ServerEnv = z.infer<typeof ServerEnvSchema>;

/** Parses env and exits with a readable list of problems. Never prints values. */
export function parseEnv<T extends z.ZodType>(
  schema: T,
  env: Record<string, string | undefined>,
): z.infer<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment. Check your .env against .env.example:\n${problems}`);
  }
  return result.data;
}
