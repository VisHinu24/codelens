/** Pure helpers behind the new-evaluation form. Nothing here stores what it is given. */
import {
  DEFAULT_RUBRIC,
  EnvValuesSchema,
  RepoUrlSchema,
  SCORE_CATEGORIES,
  type EnvValues,
  type ScoreCategory,
} from '@codelens/shared';

export type Weights = Record<ScoreCategory, number>;
export const defaultWeights = (): Weights => ({ ...DEFAULT_RUBRIC.weights });

export const weightsChanged = (w: Weights) =>
  SCORE_CATEGORIES.some((c) => w[c] !== DEFAULT_RUBRIC.weights[c]);

export const weightTotal = (w: Weights) =>
  SCORE_CATEGORIES.reduce((sum, c) => sum + (Number(w[c]) || 0), 0);

export function checkRepoUrl(url: string): { url: string } | { error: string } {
  const res = RepoUrlSchema.safeParse(url);
  return res.success
    ? { url: res.data }
    : { error: res.error.issues[0]?.message ?? 'Enter a repository URL' };
}

/** `owner/repo`, or the zip's name: the API needs a name and a pasted URL shouldn't. */
export function defaultSubmitterName(source: { repoUrl?: string; fileName?: string }) {
  if (source.fileName) return source.fileName.replace(/\.zip$/i, '').slice(0, 200) || 'Upload';
  const checked = source.repoUrl ? checkRepoUrl(source.repoUrl) : null;
  if (checked && 'url' in checked) {
    return new URL(checked.url).pathname.split('/').filter(Boolean).slice(0, 2).join('/');
  }
  return 'Submission';
}

function unquote(raw: string) {
  const v = raw.trim();
  const q = v[0];
  if (q === '"' || q === "'") {
    const end = v.indexOf(q, 1);
    if (end > 0) {
      const inner = v.slice(1, end);
      return q === '"' ? inner.replace(/\\n/g, '\n').replace(/\\"/g, '"') : inner;
    }
  }
  // Unquoted values can carry a trailing comment.
  return v.replace(/\s+#.*$/, '');
}

/** Parses pasted `.env` text. Errors name the line and never repeat a value. */
export function parseDotEnv(text: string): { values: EnvValues; errors: string[] } {
  const values: EnvValues = {};
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const m = /^(?:export\s+)?([^=\s]+)\s*=(.*)$/.exec(trimmed);
    if (!m) {
      errors.push(`Line ${i + 1}: expected KEY=value`);
      return;
    }
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(m[1]!)) {
      errors.push(`Line ${i + 1}: keys must be UPPER_SNAKE_CASE`);
      return;
    }
    const value = unquote(m[2]!);
    if (value.length > 8192) {
      errors.push(`Line ${i + 1}: value is longer than 8192 characters`);
      return;
    }
    values[m[1]!] = value;
  });
  if (!errors.length && !EnvValuesSchema.safeParse(values).success) {
    errors.push('At most 100 values');
  }
  return { values, errors };
}
