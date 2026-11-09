/**
 * The environment a project starts with: evaluator-supplied values first, then a safe stand-in
 * for every other key the static analysis found. Keys only found at runtime are filled by the shim.
 */
import type { ProjectManifest } from '@codelens/shared';
import { createRequire } from 'node:module';

type EnvType = ProjectManifest['envVars'][number]['inferredType'];
type Synth = {
  PORTS: { backend: number; frontend: number; mock: number; harness: number };
  MONGO_URL: string;
  KEY: RegExp;
  inferType: (key: string) => EnvType;
  synthValue: (key: string, type: EnvType, opts?: { seed?: string }) => string;
};
/** Shared with the in-sandbox shim, so both pick the same value for a key. */
export const synth = createRequire(import.meta.url)('../shim/synth.cjs') as Synth;
export const PORTS = synth.PORTS;

export type EnvEntry = {
  key: string;
  type: EnvType;
  /** synthesised: chosen before start · runtime: read by the code but found only at runtime · evaluator: supplied */
  source: 'synthesised' | 'runtime' | 'evaluator';
  /** Stand-in values only. Evaluator values are never stored or shown. */
  value?: string;
  documented?: boolean;
};

export type RunEnv = {
  /** Every value to set in the app's environment. Contains evaluator secrets: never log it. */
  values: Record<string, string>;
  entries: EnvEntry[];
  /** Keys whose values came from the evaluator (to redact from logs). */
  privateKeys: string[];
};

export function buildEnv(
  manifest: Pick<ProjectManifest, 'envVars'>,
  opts: { seed: string; evaluator?: Record<string, string> },
): RunEnv {
  const evaluator = Object.fromEntries(
    Object.entries(opts.evaluator ?? {}).filter(([k]) => synth.KEY.test(k)),
  );
  const values: Record<string, string> = { NODE_ENV: 'development' };
  const entries: EnvEntry[] = [];
  for (const v of manifest.envVars) {
    if (v.scope === 'frontend' || v.key in evaluator) continue;
    if (v.key === 'NODE_ENV') continue;
    const value = synth.synthValue(v.key, v.inferredType, { seed: opts.seed });
    values[v.key] = value;
    entries.push({
      key: v.key,
      type: v.inferredType,
      source: 'synthesised',
      value,
      documented: v.documented,
    });
  }
  for (const [key, value] of Object.entries(evaluator)) {
    values[key] = value;
    entries.push({ key, type: synth.inferType(key), source: 'evaluator' });
  }
  return {
    values,
    entries: entries.sort((a, b) => a.key.localeCompare(b.key)),
    privateKeys: Object.keys(evaluator),
  };
}

/** Replaces evaluator values in text (logs) so they're never stored. */
export function redactEnvValues(
  text: string,
  values: Record<string, string>,
  privateKeys: string[],
) {
  let out = text;
  for (const k of privateKeys) {
    const v = values[k];
    if (v && v.length >= 4) out = out.split(v).join(`[${k}]`);
  }
  return out;
}

/** Single-quoted `KEY='value'` lines a shell can source. Keys are validated before this. */
export function toShellEnv(values: Record<string, string>) {
  return Object.entries(values)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `${k}='${v.replace(/'/g, `'\\''`)}'`)
    .join('\n');
}
