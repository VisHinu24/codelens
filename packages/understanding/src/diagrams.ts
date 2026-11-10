/**
 * Diagrams, generated from facts (no AI): the architecture as a Mermaid flowchart, the data
 * model as a Mermaid ER diagram, and the API as a table. Every name that goes into Mermaid is
 * reduced to safe characters, so a project's odd file or field names can't break the syntax.
 */
import type { ProjectManifest } from '@codelens/shared';
import type { ArchitectureFacts, Layer } from './architecture';
import { singular, type Feature, type FeatureRoute } from './features';

const nodeId = (l: Layer) => `L_${l}`;
/** Text inside a quoted Mermaid label: no quotes, brackets or line breaks. */
const label = (s: string) =>
  s
    .replace(/["`<>{}[\]|#;\n\r]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function architectureMermaid(a: ArchitectureFacts, manifest: ProjectManifest): string {
  const out = ['flowchart LR'];
  const present = new Set(a.layers.filter((l) => l.side !== 'test').map((l) => l.layer));
  const side = (s: 'frontend' | 'backend', title: string) => {
    const ls = a.layers.filter((l) => l.side === s);
    if (!ls.length) return;
    out.push(`  subgraph ${s === 'frontend' ? 'FE' : 'BE'}["${label(title)}"]`);
    for (const l of ls)
      out.push(`    ${nodeId(l.layer)}["${label(`${l.label} (${l.files.length})`)}"]`);
    out.push('  end');
  };
  side('frontend', `Frontend${a.frontend ? `: ${a.frontend.dir} (${a.frontend.tool})` : ''}`);
  side('backend', `Backend${a.backend ? `: ${a.backend.dir}` : ''}`);
  const db = a.backend && a.backend.mongo !== 'none';
  if (db) out.push('  DB[("MongoDB")]');

  for (const e of a.layerEdges)
    if (present.has(e.from) && present.has(e.to))
      out.push(`  ${nodeId(e.from)} -->|"${e.imports} imports"| ${nodeId(e.to)}`);

  // Frontend → backend: matched API calls, by the caller's layer and the route's layer.
  const routeFile = new Map(manifest.routes.map((r) => [r.id, r.declaredAt.file]));
  const calls = new Map<string, number>();
  for (const c of manifest.apiCalls) {
    if (!c.routeId) continue;
    const from = a.fileLayer[c.location.file];
    const to = a.fileLayer[routeFile.get(c.routeId) ?? ''];
    if (!from || !to || !present.has(from) || !present.has(to)) continue;
    const k = `${from}\u0000${to}`;
    calls.set(k, (calls.get(k) ?? 0) + 1);
  }
  for (const [k, n] of calls) {
    const [from, to] = k.split('\u0000') as [Layer, Layer];
    out.push(`  ${nodeId(from)} -. "${n} API calls" .-> ${nodeId(to)}`);
  }
  if (db && present.has('model')) out.push(`  ${nodeId('model')} --> DB`);
  return out.join('\n');
}

const ident = (s: string, fallback: string) => {
  const v = s
    .replace(/[^A-Za-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return /^[A-Za-z]/.test(v) ? v : v ? `${fallback}${v}` : fallback;
};

const MAX_FIELDS = 25;

/** Mermaid ER diagram of the Mongoose models and their `ref` links; null without models. */
export function erMermaid(manifest: ProjectManifest): string | null {
  if (!manifest.models.length) return null;
  const names = new Map<string, string>();
  const used = new Set<string>();
  // Two models with the same name (in different files) get `User`, `User2`, ...
  const entities = manifest.models.map((m) => {
    let id = ident(m.name, 'Model');
    for (let i = 2; used.has(id); i++) id = `${ident(m.name, 'Model')}${i}`;
    used.add(id);
    if (!names.has(m.name.toLowerCase())) names.set(m.name.toLowerCase(), id);
    return id;
  });
  const target = (ref: string) => {
    const r = ref.toLowerCase();
    return names.get(r) ?? names.get(singular(r)) ?? null;
  };

  const out = ['erDiagram'];
  const rels: string[] = [];
  const seen = new Set<string>();
  manifest.models.forEach((m, i) => {
    const entity = entities[i]!;
    out.push(`  ${entity} {`);
    out.push('    ObjectId id PK');
    for (const f of m.fields.slice(0, MAX_FIELDS)) {
      const array = /^Array</.test(f.type);
      const base = f.type.replace(/^Array<(.*)>$/, '$1');
      const type = ident(array ? `${base}_list` : base, 'T');
      const key = f.ref ? ' FK' : f.unique ? ' UK' : '';
      const note = f.required ? ' "required"' : '';
      out.push(`    ${type} ${ident(f.name, 'f')}${key}${note}`);
      const to = f.ref ? target(f.ref) : null;
      if (to) {
        const line = array
          ? `  ${entity} }o--o{ ${to} : "${label(f.name)}"`
          : `  ${to} ||--o{ ${entity} : "${label(f.name)}"`;
        if (!seen.has(line)) {
          seen.add(line);
          rels.push(line);
        }
      }
    }
    if (m.fields.length > MAX_FIELDS)
      out.push(`    more ${ident(`fields_${m.fields.length - MAX_FIELDS}`, 'f')}`);
    out.push('  }');
  });
  return [...out, ...rels].join('\n');
}

export type ApiRow = {
  method: string;
  path: string;
  auth: boolean;
  handler: string;
  model: string | null;
  feature: string;
  status: FeatureRoute['status'];
  latencyMs: number | null;
  reason: string;
};

/** One row per route, grouped by feature. */
export function apiTable(features: readonly Feature[]): ApiRow[] {
  return features.flatMap((f) =>
    f.routes
      .filter((r) => r.owned)
      .map((r) => ({
        method: r.method,
        path: r.path,
        auth: r.protected,
        handler: `${r.handler.file}${r.handler.line ? `:${r.handler.line}` : ''}`,
        model: r.model,
        feature: f.name,
        status: r.status,
        latencyMs: r.latencyMs,
        reason: r.reason,
      })),
  );
}

const STATUS_TEXT: Record<ApiRow['status'], string> = {
  pass: 'passed',
  fail: 'failed',
  not_executed: 'not executed',
  not_tested: 'not tested',
};

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function apiTableMarkdown(rows: readonly ApiRow[]): string {
  const head =
    '| Method | Path | Auth | Handler | Model | Feature | Status |\n| --- | --- | --- | --- | --- | --- | --- |';
  return [
    head,
    ...rows.map(
      (r) =>
        `| ${r.method} | \`${cell(r.path)}\` | ${r.auth ? 'yes' : ''} | ${cell(r.handler)} | ${cell(r.model ?? '')} | ${cell(r.feature)} | ${STATUS_TEXT[r.status]}${r.status === 'pass' || !r.reason ? '' : `: ${cell(r.reason.slice(0, 80))}`} |`,
    ),
  ].join('\n');
}
