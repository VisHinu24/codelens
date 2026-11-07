import { LAYOUTS, PACKAGE_MANAGERS } from '@codelens/shared';
import { z } from 'zod';

/** One labelled repo in the benchmark set. */
export const BenchmarkRepoSchema = z.object({
  /** Short unique slug, e.g. `student-ecommerce-01`. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  repoUrl: z.url(),
  /** Pin a commit so results stay comparable between builds. */
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/)
    .optional(),
  origin: z.enum(['student', 'hackathon', 'tutorial', 'other']),
  /** Expected detection result. `unsupported` = out of V1 scope (should be flagged, not crash). */
  layout: z.enum([...LAYOUTS.filter((l) => l !== 'unknown'), 'unsupported']),
  packageManager: z.enum(PACKAGE_MANAGERS),
  /** Would a human get this running without editing code? Leave out until someone has tried. */
  expectedToRun: z.boolean().optional(),
  knownIssues: z.array(z.string()).default([]),
  notes: z.string().optional(),
  labelledBy: z.string().optional(),
});
export type BenchmarkRepo = z.infer<typeof BenchmarkRepoSchema>;

export const BenchmarkFileSchema = z
  .object({ repos: z.array(BenchmarkRepoSchema) })
  .superRefine(({ repos }, ctx) => {
    const ids = new Set<string>();
    const urls = new Set<string>();
    repos.forEach((r, i) => {
      if (ids.has(r.id))
        ctx.addIssue({ code: 'custom', message: `Duplicate id ${r.id}`, path: ['repos', i, 'id'] });
      const url = r.repoUrl
        .toLowerCase()
        .replace(/\.git$/, '')
        .replace(/\/$/, '');
      if (urls.has(url))
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate repo ${r.repoUrl}`,
          path: ['repos', i, 'repoUrl'],
        });
      ids.add(r.id);
      urls.add(url);
    });
  });

/** One line of a results file (JSONL) written by a pipeline build run against the set. */
export const BenchmarkResultSchema = z.object({
  id: z.string(),
  runResult: z.enum(['running', 'partially_running', 'failed', 'unsupported', 'error']),
  /** True if an AI fix or evaluator-supplied value was needed to get it running. */
  assisted: z.boolean().default(false),
  detectedLayout: z.string().optional(),
  durationMs: z.number().optional(),
});
export type BenchmarkResult = z.infer<typeof BenchmarkResultSchema>;
