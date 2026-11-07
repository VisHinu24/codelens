/**
 * Code metrics from the ASTs: per-function cyclomatic complexity and size, file sizes,
 * and copy-paste detection over normalised token windows (the approach jscpd uses).
 */
import { endLineOf, isFunctionNode, keyName, lineOf, walk, type t } from './ast';

export type FunctionMetric = {
  file: string;
  name: string;
  line: number;
  lines: number;
  complexity: number;
};

export type Clone = {
  tokens: number;
  a: { file: string; startLine: number; endLine: number };
  b: { file: string; startLine: number; endLine: number };
};

const BRANCHES = new Set([
  'IfStatement',
  'ConditionalExpression',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement',
  'CatchClause',
  'SwitchCase',
]);

function functionName(fn: t.Node, parent: t.Node | undefined): string {
  if ((fn.type === 'FunctionDeclaration' || fn.type === 'FunctionExpression') && fn.id)
    return fn.id.name;
  if ((fn.type === 'ObjectMethod' || fn.type === 'ClassMethod') && keyName(fn.key))
    return keyName(fn.key)!;
  if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier')
    return parent.id.name;
  if (parent?.type === 'ObjectProperty' && keyName(parent.key)) return keyName(parent.key)!;
  if (parent?.type === 'AssignmentExpression') {
    const left = parent.left;
    if (left.type === 'MemberExpression' && left.property.type === 'Identifier')
      return left.property.name;
  }
  return '<anonymous>';
}

/** Cyclomatic complexity of each function (nested functions counted separately). */
export function functionMetrics(file: string, ast: t.File): FunctionMetric[] {
  const out: FunctionMetric[] = [];
  walk(ast.program, (n, ancestors) => {
    if (!isFunctionNode(n)) return;
    let complexity = 1;
    walk(n.body, (c) => {
      if (isFunctionNode(c)) return 'skip';
      if (BRANCHES.has(c.type) && !(c.type === 'SwitchCase' && !c.test)) complexity++;
      else if (
        c.type === 'LogicalExpression' &&
        (c.operator === '&&' || c.operator === '||' || c.operator === '??')
      )
        complexity++;
    });
    out.push({
      file,
      name: functionName(n, ancestors.at(-1)),
      line: lineOf(n),
      lines: endLineOf(n) - lineOf(n) + 1,
      complexity,
    });
  });
  return out;
}

type Tok = { id: number; line: number };

/** Normalises tokens so renamed variables and changed literals still count as copies. */
export function normalisedTokens(ast: t.File, vocab: Map<string, number>): Tok[] {
  const out: Tok[] = [];
  for (const raw of (ast.tokens ?? []) as Array<{
    type: string | { label: string };
    value?: unknown;
    loc?: { start: { line: number } };
  }>) {
    if (typeof raw.type === 'string') continue; // comments
    const label = raw.type.label;
    let key: string;
    if (label === 'name' || label === 'jsxName' || label === '#name') key = 'ID';
    else if (label === 'string' || label === 'template' || label === 'jsxText') key = 'STR';
    else if (label === 'num' || label === 'bigint' || label === 'decimal') key = 'NUM';
    else if (label === 'eof') continue;
    else key = label;
    let id = vocab.get(key);
    if (id === undefined) {
      id = vocab.size + 1;
      vocab.set(key, id);
    }
    out.push({ id, line: raw.loc?.start.line ?? 0 });
  }
  return out;
}

/**
 * Finds duplicated token runs of at least `window` tokens across (and within) files.
 * Rolling hash over each window, verified token by token, then extended greedily.
 */
export function findClones(
  files: Array<{ file: string; tokens: Tok[] }>,
  window = 70,
  maxClones = 200,
) {
  const B = 1_000_003;
  let Bpow = 1;
  for (let i = 0; i < window - 1; i++) Bpow = Math.imul(Bpow, B) >>> 0;
  const seen = new Map<number, Array<{ f: number; i: number }>>();
  const clones: Clone[] = [];
  let duplicatedTokens = 0;
  let totalTokens = 0;

  files.forEach(({ tokens }, f) => {
    totalTokens += tokens.length;
    if (tokens.length < window) return;
    let h = 0;
    for (let i = 0; i < window; i++) h = (Math.imul(h, B) + tokens[i]!.id) >>> 0;
    let skipUntil = -1;
    for (let i = 0; i + window <= tokens.length; i++) {
      if (i > 0) {
        h =
          (Math.imul((h - Math.imul(tokens[i - 1]!.id, Bpow)) >>> 0, B) +
            tokens[i + window - 1]!.id) >>>
          0;
      }
      if (i < skipUntil) continue;
      const bucket = seen.get(h);
      let matched = false;
      if (bucket) {
        for (const prev of bucket) {
          const other = files[prev.f]!.tokens;
          if (prev.f === f && prev.i + window > i) continue; // overlapping self-match
          let k = 0;
          while (k < window && other[prev.i + k]!.id === tokens[i + k]!.id) k++;
          if (k < window) continue;
          while (
            i + k < tokens.length &&
            prev.i + k < other.length &&
            other[prev.i + k]!.id === tokens[i + k]!.id &&
            !(prev.f === f && prev.i + k >= i)
          )
            k++;
          if (clones.length < maxClones) {
            clones.push({
              tokens: k,
              a: {
                file: files[prev.f]!.file,
                startLine: other[prev.i]!.line,
                endLine: other[prev.i + k - 1]!.line,
              },
              b: {
                file: files[f]!.file,
                startLine: tokens[i]!.line,
                endLine: tokens[i + k - 1]!.line,
              },
            });
          }
          duplicatedTokens += k;
          skipUntil = i + k;
          matched = true;
          break;
        }
      }
      if (!matched) {
        if (bucket) bucket.push({ f, i });
        else seen.set(h, [{ f, i }]);
      }
    }
  });

  clones.sort((x, y) => y.tokens - x.tokens);
  return {
    clones,
    duplicatedTokens,
    totalTokens,
    percentage: totalTokens ? duplicatedTokens / totalTokens : 0,
  };
}
