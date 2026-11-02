/**
 * Per-file imports/exports/declarations, plus cross-file resolution. Covers ESM and
 * CommonJS: `import x from`, `require()`, `module.exports = ...`, `exports.x = ...`,
 * re-exports, and destructured requires.
 */
import type { SourceRef } from '@codelens/shared';
import { posix } from 'node:path';
import { lineOf, requireSource, stringValue, unwrap, walk, type t } from './ast';

export type ImportBinding = { source: string; imported: string /* 'default' | '*' | name */ };

export type ExportEntry = {
  line: number;
  /** Local name it refers to (`export { a }`, `module.exports = a`). */
  local?: string;
  /** Inline value (`module.exports = { ... }`, `export default function () {}`). */
  node?: t.Node;
  /** Re-export (`export { x } from './y'`). */
  from?: ImportBinding;
};

export type ModuleInfo = {
  file: string;
  ast: t.File;
  imports: Map<string, ImportBinding>;
  exports: Map<string, ExportEntry>;
  /** Top-level declarations: name → declaring node (init expression or function/class). */
  decls: Map<string, { line: number; node: t.Node | null }>;
  /** Top-level string constants (`const API = '/api/v1'`). */
  consts: Map<string, string>;
  /** Every module specifier used (import, require, dynamic import). */
  specifiers: string[];
};

const RESOLVE_EXTS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'];

/** Resolves a relative specifier to a project file, or null for packages / missing files. */
export function resolveSpecifier(from: string, spec: string, files: ReadonlySet<string>) {
  if (!spec.startsWith('.')) return null;
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const candidates = [
    base,
    ...RESOLVE_EXTS.map((e) => base + e),
    ...RESOLVE_EXTS.map((e) => `${base}/index${e}`),
  ];
  // TS ESM imports './x.js' that is really './x.ts'
  if (/\.[cm]?js$/.test(base)) {
    const stem = base.replace(/\.[cm]?js$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  return candidates.find((c) => files.has(c)) ?? null;
}

function declare(info: ModuleInfo, id: t.Node, init: t.Node | null, line: number) {
  if (id.type === 'Identifier') {
    info.decls.set(id.name, { line, node: init });
    const s = init ? stringValue(init, info.consts) : null;
    if (s !== null) info.consts.set(id.name, s);
    const req = requireSource(init);
    if (req) info.imports.set(id.name, { source: req, imported: 'default' });
    // const x = require('y').z
    if (init && unwrap(init).type === 'MemberExpression') {
      const m = unwrap(init) as t.MemberExpression;
      const src = requireSource(m.object);
      if (src && m.property.type === 'Identifier' && !m.computed) {
        info.imports.set(id.name, { source: src, imported: m.property.name });
      }
    }
  } else if (id.type === 'ObjectPattern') {
    const src = requireSource(init);
    for (const prop of id.properties) {
      if (prop.type !== 'ObjectProperty') continue;
      const key = prop.key.type === 'Identifier' ? prop.key.name : stringValue(prop.key);
      const value = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
      if (key && value.type === 'Identifier') {
        info.decls.set(value.name, { line, node: null });
        if (src) info.imports.set(value.name, { source: src, imported: key });
      }
    }
  }
}

function exportDeclaration(info: ModuleInfo, decl: t.Declaration) {
  if (decl.type === 'VariableDeclaration') {
    for (const d of decl.declarations) {
      declare(info, d.id, d.init ?? null, lineOf(d));
      if (d.id.type === 'Identifier')
        info.exports.set(d.id.name, { local: d.id.name, line: lineOf(d) });
    }
  } else if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
    info.decls.set(decl.id.name, { line: lineOf(decl), node: decl });
    info.exports.set(decl.id.name, { local: decl.id.name, line: lineOf(decl) });
  }
}

const isModuleExports = (n: t.Node) =>
  n.type === 'MemberExpression' &&
  n.object.type === 'Identifier' &&
  n.object.name === 'module' &&
  !n.computed &&
  n.property.type === 'Identifier' &&
  n.property.name === 'exports';

function cjsExport(info: ModuleInfo, stmt: t.AssignmentExpression) {
  const left = stmt.left;
  const right = unwrap(stmt.right);
  const line = lineOf(stmt);
  if (isModuleExports(left)) {
    if (right.type === 'Identifier') info.exports.set('default', { local: right.name, line });
    else info.exports.set('default', { node: right, line });
    if (right.type === 'ObjectExpression') {
      for (const p of right.properties) {
        if (p.type === 'ObjectProperty') {
          const key = p.key.type === 'Identifier' ? p.key.name : stringValue(p.key);
          if (!key) continue;
          const v = unwrap(p.value);
          info.exports.set(
            key,
            v.type === 'Identifier'
              ? { local: v.name, line: lineOf(p) }
              : { node: v, line: lineOf(p) },
          );
        } else if (p.type === 'ObjectMethod' && p.key.type === 'Identifier') {
          info.exports.set(p.key.name, { node: p, line: lineOf(p) });
        }
      }
    }
    return;
  }
  // exports.x = ... / module.exports.x = ...
  if (left.type === 'MemberExpression' && !left.computed && left.property.type === 'Identifier') {
    const obj = left.object;
    if ((obj.type === 'Identifier' && obj.name === 'exports') || isModuleExports(obj)) {
      info.exports.set(
        left.property.name,
        right.type === 'Identifier' ? { local: right.name, line } : { node: right, line },
      );
    }
  }
}

export function analyzeModule(file: string, ast: t.File): ModuleInfo {
  const info: ModuleInfo = {
    file,
    ast,
    imports: new Map(),
    exports: new Map(),
    decls: new Map(),
    consts: new Map(),
    specifiers: [],
  };

  for (const stmt of ast.program.body) {
    switch (stmt.type) {
      case 'ImportDeclaration':
        for (const s of stmt.specifiers) {
          const imported =
            s.type === 'ImportDefaultSpecifier'
              ? 'default'
              : s.type === 'ImportNamespaceSpecifier'
                ? '*'
                : s.imported.type === 'Identifier'
                  ? s.imported.name
                  : s.imported.value;
          info.imports.set(s.local.name, { source: stmt.source.value, imported });
        }
        break;
      case 'VariableDeclaration':
        for (const d of stmt.declarations) declare(info, d.id, d.init ?? null, lineOf(d));
        break;
      case 'FunctionDeclaration':
      case 'ClassDeclaration':
        if (stmt.id) info.decls.set(stmt.id.name, { line: lineOf(stmt), node: stmt });
        break;
      case 'ExportNamedDeclaration':
        if (stmt.declaration) exportDeclaration(info, stmt.declaration);
        for (const s of stmt.specifiers) {
          if (s.type !== 'ExportSpecifier') continue;
          const exported = s.exported.type === 'Identifier' ? s.exported.name : s.exported.value;
          info.exports.set(
            exported,
            stmt.source
              ? { line: lineOf(s), from: { source: stmt.source.value, imported: s.local.name } }
              : { local: s.local.name, line: lineOf(s) },
          );
        }
        break;
      case 'ExportDefaultDeclaration': {
        const d = stmt.declaration;
        if (d.type === 'Identifier')
          info.exports.set('default', { local: d.name, line: lineOf(stmt) });
        else if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) {
          info.decls.set(d.id.name, { line: lineOf(d), node: d });
          info.exports.set('default', { local: d.id.name, line: lineOf(d) });
        } else info.exports.set('default', { node: d, line: lineOf(stmt) });
        break;
      }
      case 'ExpressionStatement':
        if (stmt.expression.type === 'AssignmentExpression') cjsExport(info, stmt.expression);
        break;
    }
  }

  walk(ast.program, (n) => {
    if (n.type === 'ImportDeclaration' || n.type === 'ExportAllDeclaration') {
      info.specifiers.push(n.source.value);
    } else if (n.type === 'ExportNamedDeclaration' && n.source) {
      info.specifiers.push(n.source.value);
    } else if (n.type === 'CallExpression') {
      const req = requireSource(n);
      if (req) info.specifiers.push(req);
      else if (n.callee.type === 'Import' && n.arguments[0]) {
        const s = stringValue(n.arguments[0]);
        if (s) info.specifiers.push(s);
      }
    }
  });
  return info;
}

export type ResolvedExport = { file: string; entry: ExportEntry; name: string };

/** Project-wide lookup over every parsed module. */
export class ModuleIndex {
  readonly files: ReadonlySet<string>;
  constructor(
    readonly modules: Map<string, ModuleInfo>,
    allFiles: Iterable<string>,
  ) {
    this.files = new Set(allFiles);
  }

  resolve(from: string, spec: string) {
    return resolveSpecifier(from, spec, this.files);
  }

  /** Follows re-exports and `export { local }` → import chains to the defining module. */
  findExport(file: string, name: string, depth = 0): ResolvedExport | null {
    if (depth > 8) return null;
    const mod = this.modules.get(file);
    const entry = mod?.exports.get(name);
    if (!mod || !entry) return null;
    if (entry.from) {
      const target = this.resolve(file, entry.from.source);
      return target ? this.findExport(target, entry.from.imported, depth + 1) : null;
    }
    if (entry.local) {
      const binding = mod.imports.get(entry.local);
      if (binding && !mod.decls.get(entry.local)?.node) {
        const target = this.resolve(file, binding.source);
        if (target && binding.imported !== '*')
          return this.findExport(target, binding.imported, depth + 1);
      }
    }
    return { file, entry, name };
  }

  /** Where `name`, used in `file`, is defined: a local declaration or an imported export. */
  locate(file: string, name: string, member?: string): SourceRef | null {
    const mod = this.modules.get(file);
    if (!mod) return null;
    const binding = mod.imports.get(name);
    if (binding) {
      const target = this.resolve(file, binding.source);
      if (!target) return null;
      const exportName =
        member && (binding.imported === 'default' || binding.imported === '*')
          ? member
          : binding.imported;
      const found =
        this.findExport(target, exportName) ?? (member ? null : this.findExport(target, 'default'));
      if (!found) return { file: target };
      return this.entryRef(found);
    }
    const decl = mod.decls.get(name);
    if (decl) {
      if (member && decl.node && unwrap(decl.node).type === 'ObjectExpression') {
        for (const p of (unwrap(decl.node) as t.ObjectExpression).properties) {
          if (
            (p.type === 'ObjectProperty' || p.type === 'ObjectMethod') &&
            p.key.type === 'Identifier' &&
            p.key.name === member
          ) {
            return { file, line: lineOf(p) };
          }
        }
      }
      return { file, line: decl.line };
    }
    return null;
  }

  private entryRef(found: ResolvedExport): SourceRef {
    const { file, entry } = found;
    if (entry.local) {
      const decl = this.modules.get(file)?.decls.get(entry.local);
      if (decl) return { file, line: decl.line };
    }
    return { file, line: entry.line };
  }

  /** file → files it imports (relative imports only). */
  importGraph() {
    const graph: Record<string, string[]> = {};
    for (const [file, mod] of this.modules) {
      const deps = new Set<string>();
      for (const spec of mod.specifiers) {
        const target = this.resolve(file, spec);
        if (target && target !== file) deps.add(target);
      }
      graph[file] = [...deps].sort();
    }
    return graph;
  }
}
