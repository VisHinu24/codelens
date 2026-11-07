import { parse, type ParserPlugin } from '@babel/parser';
import type * as t from '@babel/types';

export type { t };

/** Files we parse. Declaration files and minified bundles are skipped by `isAnalysableFile`. */
export const CODE_FILE = /\.(c|m)?[jt]sx?$/;

/** Build output, vendored code and hidden folders: not the student's source. */
const SKIP_DIRS = new Set(['dist', 'build', 'out', 'coverage', 'vendor', 'bower_components']);
const MAX_PARSE_BYTES = 400 * 1024;

export function isAnalysableFile(path: string, size?: number) {
  if (!CODE_FILE.test(path) || path.endsWith('.d.ts')) return false;
  if (/\.(min|bundle|chunk)\.[cm]?js$/.test(path)) return false;
  if (path.split('/').some((seg) => SKIP_DIRS.has(seg) || seg.startsWith('.'))) return false;
  return size === undefined || size <= MAX_PARSE_BYTES;
}

const COMMON: ParserPlugin[] = ['decorators-legacy'];

/** Error-tolerant parse. JS files get JSX; TS files get TypeScript (+ JSX for .tsx). */
export function parseCode(path: string, code: string): { ast: t.File } | { error: string } {
  const isTs = /\.(c|m)?tsx?$/.test(path);
  const attempts: ParserPlugin[][] = isTs
    ? [path.endsWith('.tsx') ? ['typescript', 'jsx', ...COMMON] : ['typescript', ...COMMON]]
    : [
        ['jsx', ...COMMON],
        ['flow', 'jsx', ...COMMON],
      ];
  let lastError = 'parse failed';
  for (const plugins of attempts) {
    try {
      const ast = parse(code, {
        sourceType: 'unambiguous',
        errorRecovery: true,
        tokens: true,
        plugins,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        allowImportExportEverywhere: true,
        allowUndeclaredExports: true,
        allowSuperOutsideMethod: true,
        allowNewTargetOutsideFunction: true,
      });
      return { ast };
    } catch (e) {
      lastError = (e as Error).message;
    }
  }
  return { error: lastError };
}

const SKIP_KEYS = new Set([
  'type',
  'loc',
  'start',
  'end',
  'range',
  'extra',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'comments',
  'tokens',
  'errors',
]);

const isNode = (v: unknown): v is t.Node =>
  !!v && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string';

/** Depth-first walk. `ancestors` is the path from the root to the node's parent. */
export function walk(
  root: t.Node,
  enter: (node: t.Node, ancestors: readonly t.Node[]) => void | 'skip',
) {
  const stack: t.Node[] = [];
  const visit = (node: t.Node) => {
    if (enter(node, stack) === 'skip') return;
    stack.push(node);
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const child of value) if (isNode(child)) visit(child);
      } else if (isNode(value)) {
        visit(value);
      }
    }
    stack.pop();
  };
  visit(root);
}

export const lineOf = (n: t.Node) => n.loc?.start.line ?? 0;
export const endLineOf = (n: t.Node) => n.loc?.end.line ?? lineOf(n);

/** Property key name for `{ a: 1 }`, `{ 'a': 1 }` and `obj.a`. */
export function keyName(key: t.Node | null | undefined): string | null {
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'StringLiteral') return key.value;
  if (key.type === 'NumericLiteral') return String(key.value);
  return null;
}

/** Strips TS-only wrappers (`x as T`, `x!`, `<T>x`) and parentheses. */
export function unwrap(n: t.Node): t.Node {
  let cur = n;
  while (
    cur.type === 'TSAsExpression' ||
    cur.type === 'TSNonNullExpression' ||
    cur.type === 'TSTypeAssertion' ||
    cur.type === 'TSSatisfiesExpression' ||
    cur.type === 'ParenthesizedExpression'
  ) {
    cur = cur.expression;
  }
  return cur;
}

/** `a.b.c` for identifiers and member chains, else null. */
export function memberPath(n: t.Node | null | undefined): string | null {
  if (!n) return null;
  const node = unwrap(n);
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MetaProperty') return `${node.meta.name}.${node.property.name}`; // import.meta
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
    const obj = memberPath(node.object);
    const prop = node.computed
      ? node.property.type === 'StringLiteral'
        ? node.property.value
        : null
      : keyName(node.property);
    return obj && prop ? `${obj}.${prop}` : null;
  }
  return null;
}

/** Static string value: literals, expression-free templates, `'a' + 'b'`, and known constants. */
export function stringValue(
  n: t.Node | null | undefined,
  consts?: Map<string, string>,
): string | null {
  if (!n) return null;
  const node = unwrap(n);
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral') {
    let out = '';
    for (let i = 0; i < node.quasis.length; i++) {
      out += node.quasis[i]!.value.cooked ?? node.quasis[i]!.value.raw;
      const expr = node.expressions[i];
      if (expr) {
        const v = stringValue(expr, consts);
        if (v === null) return null;
        out += v;
      }
    }
    return out;
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const a = stringValue(node.left, consts);
    const b = stringValue(node.right, consts);
    return a !== null && b !== null ? a + b : null;
  }
  if (node.type === 'Identifier' && consts?.has(node.name)) return consts.get(node.name)!;
  return null;
}

export type FunctionNode =
  | t.FunctionDeclaration
  | t.FunctionExpression
  | t.ArrowFunctionExpression
  | t.ObjectMethod
  | t.ClassMethod
  | t.ClassPrivateMethod;

export const isFunctionNode = (n: t.Node): n is FunctionNode =>
  n.type === 'FunctionDeclaration' ||
  n.type === 'FunctionExpression' ||
  n.type === 'ArrowFunctionExpression' ||
  n.type === 'ObjectMethod' ||
  n.type === 'ClassMethod' ||
  n.type === 'ClassPrivateMethod';

/** `require('x')` → 'x' */
export function requireSource(n: t.Node | null | undefined): string | null {
  if (!n) return null;
  const node = unwrap(n);
  if (
    node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'require' &&
    node.arguments.length === 1
  ) {
    return stringValue(node.arguments[0]);
  }
  return null;
}

/** True when JSX appears anywhere below `n`. */
export function containsJsx(n: t.Node): boolean {
  let found = false;
  walk(n, (child) => {
    if (found) return 'skip';
    if (child.type === 'JSXElement' || child.type === 'JSXFragment') found = true;
  });
  return found;
}
