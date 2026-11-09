import { z } from 'zod';

/** A location in the evaluated project's source tree. Paths are POSIX, relative to the repo root. */
export const SourceRefSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});
export type SourceRef = z.infer<typeof SourceRefSchema>;

export const PIPELINE_MODULES = [
  'M1',
  'M2',
  'M3',
  'M3a',
  'M4',
  'M5',
  'M6',
  'M7',
  'M8',
  'M9',
] as const;
export const PipelineModuleSchema = z.enum(PIPELINE_MODULES);
export type PipelineModule = z.infer<typeof PipelineModuleSchema>;

/** Path of a project folder's package.json, relative to the repo root (`.` = the root). */
export const packageJsonOf = (dir: string) =>
  dir === '.' ? 'package.json' : `${dir}/package.json`;

/** A project folder as said in a finding (`.` = "the project root"). */
export const dirLabel = (dir: string) => (dir === '.' ? 'the project root' : dir);
