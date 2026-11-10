/**
 * Similarity to common tutorials and boilerplates (PRD M7, P1): information for the evaluator,
 * never a verdict. Code is reduced to tokens (comments dropped, strings and numbers blanked,
 * names kept), cut into 30-token runs, hashed, and thinned by winnowing (the method plagiarism
 * tools such as MOSS use). The share of the project's fingerprints found in a reference is its
 * similarity. Fingerprints common to several references (Express / React boilerplate) are
 * dropped when the reference set is built, so they never count.
 */

export const FINGERPRINT = { k: 30, w: 10 } as const;

const SOURCE = /\.(c|m)?(j|t)sx?$/;
const SKIP = /(\.min\.|\.d\.ts$|(^|\/)(dist|build|public|vendor|coverage)\/|\.(test|spec)\.)/;

/** Tokens of JS / TS / JSX code: names and keywords kept, strings `S`, numbers `N`, no comments. */
export function tokenize(code: string): Array<{ t: string; line: number }> {
  const out: Array<{ t: string; line: number }> = [];
  let line = 1;
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i]!;
    if (c === '\n') {
      line++;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    if (c === '/' && code[i + 1] === '/') {
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const start = line;
      i++;
      while (i < n && code[i] !== c) {
        if (code[i] === '\\') i++;
        else if (code[i] === '\n') line++;
        i++;
      }
      i++;
      out.push({ t: 'S', line: start });
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(code[j]!)) j++;
      out.push({ t: code.slice(i, j).toLowerCase(), line });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(code[j]!)) j++;
      out.push({ t: 'N', line });
      i = j;
      continue;
    }
    out.push({ t: c, line });
    i++;
  }
  return out;
}

/** 32-bit FNV-1a. */
function hash(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export type Fingerprint = { hash: number; file: string; line: number; endLine: number };

/** Winnowed fingerprints of one file. */
export function fileFingerprints(file: string, code: string, opts = FINGERPRINT): Fingerprint[] {
  const toks = tokenize(code);
  if (toks.length < opts.k) return [];
  const grams: Fingerprint[] = [];
  for (let i = 0; i + opts.k <= toks.length; i++) {
    let s = '';
    for (let j = i; j < i + opts.k; j++) s += toks[j]!.t + '\u0001';
    grams.push({ hash: hash(s), file, line: toks[i]!.line, endLine: toks[i + opts.k - 1]!.line });
  }
  // Winnowing: the smallest hash of every window of w grams (rightmost on ties).
  const out: Fingerprint[] = [];
  let last = -1;
  for (let i = 0; i + opts.w <= grams.length; i++) {
    let m = i;
    for (let j = i; j < i + opts.w; j++) if (grams[j]!.hash <= grams[m]!.hash) m = j;
    if (m !== last) {
      out.push(grams[m]!);
      last = m;
    }
  }
  if (!out.length && grams.length) out.push(grams.reduce((a, b) => (b.hash < a.hash ? b : a)));
  return out;
}

export const isFingerprintable = (file: string) => SOURCE.test(file) && !SKIP.test(file);

/** All fingerprints of a project's source files (first place each hash appears). */
export function projectFingerprints(
  files: Iterable<{ file: string; text: string }>,
): Map<number, Fingerprint> {
  const map = new Map<number, Fingerprint>();
  for (const { file, text } of files) {
    if (!isFingerprintable(file) || text.length > 300 * 1024) continue;
    for (const fp of fileFingerprints(file, text)) if (!map.has(fp.hash)) map.set(fp.hash, fp);
  }
  return map;
}

export type Reference = {
  id: string;
  name: string;
  repoUrl: string;
  commit: string;
  /** Sorted unique fingerprint hashes, base 36, space separated. */
  hashes: string;
};

export type ReferenceSet = {
  version: 1;
  k: number;
  w: number;
  builtAt: string;
  /** Hashes found in at least this many references were dropped as boilerplate. */
  commonThreshold: number;
  /** The dropped boilerplate hashes (base 36): left out on the project side too. */
  common: string;
  references: Reference[];
};

/** Builds the reference set, dropping fingerprints shared by `commonThreshold` or more references. */
export function buildReferenceSet(
  refs: Array<Omit<Reference, 'hashes'> & { fingerprints: Iterable<number> }>,
  commonThreshold = 4,
): ReferenceSet {
  const sets = refs.map((r) => new Set(r.fingerprints));
  const count = new Map<number, number>();
  for (const s of sets) for (const h of s) count.set(h, (count.get(h) ?? 0) + 1);
  return {
    version: 1,
    k: FINGERPRINT.k,
    w: FINGERPRINT.w,
    builtAt: new Date().toISOString(),
    commonThreshold,
    common: [...count.entries()]
      .filter(([, c]) => c >= commonThreshold)
      .map(([h]) => h)
      .sort((a, b) => a - b)
      .map((h) => h.toString(36))
      .join(' '),
    references: refs.map((r, i) => ({
      id: r.id,
      name: r.name,
      repoUrl: r.repoUrl,
      commit: r.commit,
      hashes: [...sets[i]!]
        .filter((h) => (count.get(h) ?? 0) < commonThreshold)
        .sort((a, b) => a - b)
        .map((h) => h.toString(36))
        .join(' '),
    })),
  };
}

export type SimilarityMatch = {
  referenceId: string;
  name: string;
  repoUrl: string;
  /** Share of the project's fingerprints found in the reference (0–1). */
  similarity: number;
  shared: number;
  /** The project's fingerprints, boilerplate excluded. */
  projectFingerprints: number;
  /** Project files with the most shared fingerprints, with the line span they cover. */
  topFiles: Array<{ file: string; shared: number; line: number; endLine: number }>;
};

export type SimilarityResult = {
  projectFingerprints: number;
  references: number;
  /** Matches at or above the threshold, most similar first. */
  matches: SimilarityMatch[];
  /** The closest reference even below the threshold (for the report's "no match" line). */
  closest: { name: string; similarity: number } | null;
  threshold: number;
};

const sameRepo = (a: string, b: string) =>
  a
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/\/+$/, '') ===
  b
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');

/** Compares a project with the reference set. The project's own repo is never compared with itself. */
export function compareToReferences(
  project: Map<number, Fingerprint>,
  set: ReferenceSet,
  opts: { repoUrl?: string; threshold?: number } = {},
): SimilarityResult {
  const threshold = opts.threshold ?? 0.2;
  const refs = set.references
    .filter((r) => !opts.repoUrl || !sameRepo(r.repoUrl, opts.repoUrl))
    .map((r) => ({
      r,
      hashes: new Set(r.hashes ? r.hashes.split(' ').map((h) => parseInt(h, 36)) : []),
    }));
  // Boilerplate never counts, on either side.
  const common = new Set(set.common ? set.common.split(' ').map((h) => parseInt(h, 36)) : []);
  const own = [...project].filter(([h]) => !common.has(h));
  const total = own.length;
  const all: SimilarityMatch[] = refs.map(({ r, hashes }) => {
    const byFile = new Map<string, { shared: number; line: number; endLine: number }>();
    let shared = 0;
    for (const [h, fp] of own) {
      if (!hashes.has(h)) continue;
      shared++;
      const f = byFile.get(fp.file) ?? { shared: 0, line: fp.line, endLine: fp.endLine };
      f.shared++;
      f.line = Math.min(f.line, fp.line);
      f.endLine = Math.max(f.endLine, fp.endLine);
      byFile.set(fp.file, f);
    }
    return {
      referenceId: r.id,
      name: r.name,
      repoUrl: r.repoUrl,
      similarity: total ? Number((shared / total).toFixed(4)) : 0,
      shared,
      projectFingerprints: total,
      topFiles: [...byFile.entries()]
        .map(([file, v]) => ({ file, ...v }))
        .sort((a, b) => b.shared - a.shared || a.file.localeCompare(b.file))
        .slice(0, 5),
    };
  });
  all.sort((a, b) => b.similarity - a.similarity || a.name.localeCompare(b.name));
  return {
    projectFingerprints: total,
    references: refs.length,
    matches: all.filter((m) => m.similarity >= threshold && m.shared >= 20),
    closest: all[0] ? { name: all[0].name, similarity: all[0].similarity } : null,
    threshold,
  };
}
