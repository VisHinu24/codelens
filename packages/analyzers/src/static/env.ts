/**
 * Environment variables the project reads: `process.env.X`, `process.env['X']`,
 * `const { A, B } = process.env`, `import.meta.env.VITE_X`, plus keys documented in
 * `.env.example` (and friends) and the README. Values are never read or stored.
 */
import type { ProjectManifest, SourceRef } from '@codelens/shared';
import { posix } from 'node:path';
import type { ProjectTree } from '../tree';
import { keyName, lineOf, memberPath, unwrap, walk, type t } from './ast';
import type { ModuleIndex } from './modules';

type EnvVar = ProjectManifest['envVars'][number];
type EnvType = EnvVar['inferredType'];

const EXAMPLE_FILE =
  /(^|\/)\.env\.(example|sample|template|dist|defaults)$|(^|\/)(example|sample)\.env$/i;
const README = /(^|\/)readme(\.md|\.txt)?$/i;
const KEY = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Guesses what kind of value a key holds, from its name and how the code uses it. */
export function inferEnvType(
  key: string,
  usage: { numeric?: boolean; boolean?: boolean } = {},
): EnvType {
  const k = key.toUpperCase();
  if (/MONGO|DATABASE_URL|DB_URI|DB_URL|DB_CONN/.test(k)) return 'mongo_uri';
  if (k === 'PORT' || k.endsWith('_PORT')) return 'port';
  if (/SECRET|PRIVATE|PASSWORD|PASSWD|PASS$|TOKEN|API_?KEY|_KEY$|SALT|CREDENTIAL/.test(k))
    return 'secret';
  if (/EMAIL|MAIL_FROM|MAIL_USER|SMTP_USER/.test(k)) return 'email';
  if (/URL|URI|HOST|ORIGIN|ENDPOINT|DOMAIN/.test(k)) return 'url';
  if (usage.boolean || /^(IS|ENABLE|USE|DISABLE|ALLOW)_|DEBUG/.test(k)) return 'boolean';
  if (usage.numeric || /TIMEOUT|LIMIT|COUNT|MAX|MIN|SIZE|ROUNDS|TTL/.test(k)) return 'number';
  return 'string';
}

/** `process.env.X` / `import.meta.env.X` → 'X' */
function envKeyOf(n: t.Node): string | null {
  if (n.type !== 'MemberExpression' && n.type !== 'OptionalMemberExpression') return null;
  const obj = memberPath(n.object);
  if (obj !== 'process.env' && obj !== 'import.meta.env') return null;
  const key = n.computed
    ? n.property.type === 'StringLiteral'
      ? n.property.value
      : null
    : keyName(n.property);
  return key && KEY.test(key) ? key : null;
}

export async function extractEnvVars(opts: {
  index: ModuleIndex;
  tree: ProjectTree;
  backendFiles: Set<string>;
  frontendFiles: Set<string>;
}): Promise<EnvVar[]> {
  const found = new Map<
    string,
    {
      sources: SourceRef[];
      numeric: boolean;
      boolean: boolean;
      scopes: Set<string>;
      documented: boolean;
    }
  >();
  const note = (
    key: string,
    ref: SourceRef,
    scope: string | null,
    usage: { numeric?: boolean; boolean?: boolean } = {},
  ) => {
    const e = found.get(key) ?? {
      sources: [],
      numeric: false,
      boolean: false,
      scopes: new Set(),
      documented: false,
    };
    if (e.sources.length < 20) e.sources.push(ref);
    e.numeric ||= !!usage.numeric;
    e.boolean ||= !!usage.boolean;
    if (scope) e.scopes.add(scope);
    found.set(key, e);
    return e;
  };

  for (const [file, mod] of opts.index.modules) {
    const scope = opts.frontendFiles.has(file)
      ? 'frontend'
      : opts.backendFiles.has(file)
        ? 'backend'
        : null;
    walk(mod.ast.program, (n, ancestors) => {
      const key = envKeyOf(n);
      if (key) {
        const parent = ancestors.at(-1);
        const call = parent?.type === 'CallExpression' ? memberPath(parent.callee) : null;
        const numeric = !!call && /^(Number|parseInt|parseFloat)$/.test(call);
        const boolean =
          parent?.type === 'BinaryExpression' &&
          /^[!=]==?$/.test(parent.operator) &&
          [parent.left, parent.right].some(
            (s) => s.type === 'StringLiteral' && /^(true|false)$/i.test(s.value),
          );
        note(key, { file, line: lineOf(n) }, scope, { numeric, boolean });
        return;
      }
      // const { A, B = 'x' } = process.env
      if (n.type === 'VariableDeclarator' && n.init && n.id.type === 'ObjectPattern') {
        const src = memberPath(unwrap(n.init));
        if (src !== 'process.env' && src !== 'import.meta.env') return;
        for (const p of n.id.properties) {
          const k = p.type === 'ObjectProperty' ? keyName(p.key) : null;
          if (k && KEY.test(k)) note(k, { file, line: lineOf(p) }, scope);
        }
      }
    });
  }

  // Documented keys: .env.example & co., then README mentions.
  for (const file of opts.tree.files) {
    if (!EXAMPLE_FILE.test(file)) continue;
    const text = (await opts.tree.read(file)) ?? '';
    text.split(/\r?\n/).forEach((line, i) => {
      const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]{1,63})\s*=/);
      if (m) note(m[1]!, { file, line: i + 1 }, null).documented = true;
    });
  }
  const readme =
    opts.tree.files.find((f) => README.test(f) && !f.includes('/')) ??
    opts.tree.files.find((f) => README.test(f));
  if (readme) {
    const text = (await opts.tree.read(readme)) ?? '';
    for (const [key, e] of found) {
      if (new RegExp(`\\b${key}\\b`).test(text)) {
        e.documented = true;
        const line = text.split(/\r?\n/).findIndex((l) => l.includes(key));
        if (e.sources.length < 20) e.sources.push({ file: readme, line: line + 1 });
      }
    }
  }

  return [...found.entries()]
    .map(([key, e]) => ({
      key,
      inferredType: inferEnvType(key, e),
      sources: e.sources,
      documented: e.documented,
      scope: (e.scopes.size === 2 ? 'both' : ([...e.scopes][0] ?? 'unknown')) as EnvVar['scope'],
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/** `.env` files committed with real values (not examples). */
export const isCommittedEnvFile = (file: string) =>
  /^\.env(\.(local|development|dev|production|prod|staging|test))?$/i.test(posix.basename(file));
