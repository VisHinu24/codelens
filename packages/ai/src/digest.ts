/**
 * AST-metadata digest: what the model reads instead of raw code (PRD token budget). Per file it
 * lists imports, functions with line ranges, routes, models, pages and API calls, all with the
 * paths and lines the validator later checks citations against. Evidence IDs from the
 * deterministic stages are listed so AI claims can cite them.
 */
import type { Evidence, ProjectManifest } from '@codelens/shared';
import { estimateTokens } from './budget';

export type DigestInput = {
  manifest: ProjectManifest;
  /** Functions from static analysis (`ast-index/functions.json`). */
  functions: ReadonlyArray<{
    file: string;
    name: string;
    line: number;
    lines: number;
    complexity: number;
  }>;
  /** File → files it imports (`static/import-graph.json`). */
  importGraph: Readonly<Record<string, readonly string[]>>;
  lineCounts: ReadonlyMap<string, number>;
  evidence?: readonly Evidence[];
  /** Cap on evidence lines listed (most useful first: files, then tool output, logs, traces). */
  maxEvidence?: number;
};

export type DigestSection = { file: string; text: string; tokens: number };

export type Digest = {
  header: string;
  sections: DigestSection[];
  evidence: string;
  tokens: number;
};

const range = (line?: number, endLine?: number) =>
  line === undefined ? '' : endLine && endLine !== line ? `${line}-${endLine}` : `${line}`;

function sideOf(file: string, m: ProjectManifest) {
  const inDir = (dir?: string) =>
    dir !== undefined && (dir === '.' || file === dir || file.startsWith(`${dir}/`));
  if (m.frontend && m.backend && m.frontend.dir !== m.backend.dir) {
    if (inDir(m.frontend.dir)) return 'frontend';
    if (inDir(m.backend.dir)) return 'backend';
  }
  return '';
}

function header(m: ProjectManifest, files: number) {
  const parts = [
    `layout: ${m.layout}`,
    m.backend
      ? `backend: ${m.backend.dir} (entry ${m.backend.entryFile ?? 'unknown'}, mongo ${m.backend.mongo})`
      : 'backend: none found',
    m.frontend ? `frontend: ${m.frontend.dir} (${m.frontend.tool})` : 'frontend: none found',
    `counts: ${files} source files, ${m.routes.length} routes, ${m.models.length} models, ${m.pages.length} pages, ${m.apiCalls.length} frontend API calls`,
  ];
  return `# Project digest\n${parts.join('\n')}`;
}

function evidenceLine(e: Evidence) {
  const what =
    e.kind === 'file'
      ? `${e.ref.file}${e.ref.line ? `:${range(e.ref.line, e.ref.endLine)}` : ''}`
      : e.kind === 'log'
        ? `log ${e.logKey.split('/').pop()} lines ${e.lines[0]}-${e.lines[1]}`
        : e.kind === 'api_trace'
          ? `request ${e.method} ${e.path}${e.status ? ` → ${e.status}` : ''}`
          : `${e.tool}${e.ruleId ? ` ${e.ruleId}` : ''}${e.ref ? ` at ${e.ref.file}:${e.ref.line ?? ''}` : ''}`;
  return `${e.id} [${e.kind}] ${what}${e.summary ? ` — ${e.summary}` : ''}`;
}

const KIND_ORDER = { file: 0, tool: 1, log: 2, api_trace: 3 } as const;

export function buildDigest(input: DigestInput): Digest {
  const m = input.manifest;
  const byFile = new Map<string, string[]>();
  const add = (file: string, line: string) => {
    if (!input.lineCounts.has(file)) return;
    const list = byFile.get(file) ?? [];
    list.push(line);
    byFile.set(file, list);
  };

  for (const [file, deps] of Object.entries(input.importGraph))
    if (deps.length) add(file, `imports: ${deps.join(', ')}`);
  const fnsByFile = new Map<string, string[]>();
  for (const f of input.functions) {
    const list = fnsByFile.get(f.file) ?? [];
    list.push(
      `${f.name} ${range(f.line, f.line + Math.max(0, f.lines - 1))}${f.complexity > 5 ? ` cx${f.complexity}` : ''}`,
    );
    fnsByFile.set(f.file, list);
  }
  for (const [file, list] of fnsByFile) add(file, `functions: ${list.join('; ')}`);
  for (const r of m.routes) {
    const mw = r.middleware.length ? ` [${r.middleware.join(', ')}]` : '';
    const handler =
      r.handler.file !== r.declaredAt.file || r.handler.line !== r.declaredAt.line
        ? ` → handler ${r.handler.file}:${r.handler.line ?? ''}`
        : '';
    add(
      r.declaredAt.file,
      `route: ${r.method} ${r.path} @${r.declaredAt.line ?? '?'}${mw}${handler}${r.mounted ? '' : ' (never mounted)'}`,
    );
  }
  for (const model of m.models) {
    const fields = model.fields
      .map(
        (f) =>
          `${f.name}:${f.type}${f.required ? '!' : ''}${f.unique ? ' unique' : ''}${f.ref ? `→${f.ref}` : ''}`,
      )
      .join(', ');
    add(model.location.file, `model: ${model.name} @${model.location.line ?? '?'} {${fields}}`);
  }
  for (const p of m.pages)
    add(
      p.location.file,
      `page: ${p.path} → ${p.component}${p.componentFile ? ` (${p.componentFile})` : ''} @${p.location.line ?? '?'}`,
    );
  for (const c of m.apiCalls)
    add(
      c.location.file,
      `api call: ${c.method} ${c.path} @${c.location.line ?? '?'}${c.routeId ? '' : ' (no matching backend route)'}`,
    );

  const sections: DigestSection[] = [...byFile.keys()].sort().map((file) => {
    const side = sideOf(file, m);
    const text = `## ${file} (${input.lineCounts.get(file)} lines${side ? `, ${side}` : ''})\n${byFile.get(file)!.join('\n')}`;
    return { file, text, tokens: estimateTokens(text) };
  });

  const ev = [...(input.evidence ?? [])]
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
    .slice(0, input.maxEvidence ?? 150)
    .map(evidenceLine);
  const evidence = ev.length ? `# Evidence IDs you may cite\n${ev.join('\n')}` : '';
  const head = header(m, sections.length);
  return {
    header: head,
    sections,
    evidence,
    tokens:
      estimateTokens(head) + estimateTokens(evidence) + sections.reduce((n, s) => n + s.tokens, 0),
  };
}

/**
 * Splits the digest into inputs of at most `maxTokens` each. Every chunk repeats the header;
 * the evidence list goes with the first chunk.
 */
export function digestChunks(d: Digest, maxTokens: number): string[] {
  const chunks: string[] = [];
  const base = estimateTokens(d.header);
  let current: string[] = [];
  let size = base + estimateTokens(d.evidence);
  const flush = () => {
    if (!current.length) return;
    chunks.push(
      [d.header, ...(chunks.length === 0 && d.evidence ? [d.evidence] : []), ...current].join(
        '\n\n',
      ),
    );
    current = [];
    size = base;
  };
  for (const s of d.sections) {
    if (current.length && size + s.tokens > maxTokens) flush();
    current.push(s.text);
    size += s.tokens;
  }
  flush();
  if (!chunks.length) chunks.push([d.header, d.evidence].filter(Boolean).join('\n\n'));
  return chunks;
}
