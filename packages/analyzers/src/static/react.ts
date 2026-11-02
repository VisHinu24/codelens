/** React Router pages (JSX `<Route>` and object route configs) and component definitions. */
import { stableId, type ProjectManifest, type SourceRef } from '@codelens/shared';
import { containsJsx, keyName, lineOf, stringValue, unwrap, walk, type t } from './ast';
import type { ModuleIndex } from './modules';
import { joinPaths } from './routes';

type Page = ProjectManifest['pages'][number];
type Component = ProjectManifest['components'][number];

const jsxName = (n: t.JSXOpeningElement['name']): string =>
  n.type === 'JSXIdentifier'
    ? n.name
    : n.type === 'JSXMemberExpression'
      ? `${jsxName(n.object)}.${n.property.name}`
      : `${n.namespace.name}:${n.name.name}`;

const isRouteTag = (el: t.JSXElement) => /(^|\.)Route$/.test(jsxName(el.openingElement.name));

/** Innermost capitalised component in `element={<Guard><Page/></Guard>}`. */
function innerComponent(n: t.Node | null | undefined): string | null {
  if (!n) return null;
  let found: string | null = null;
  walk(n, (child) => {
    if (child.type === 'JSXOpeningElement') {
      const name = jsxName(child.name);
      if (/^[A-Z]/.test(name.split('.').pop()!)) found = name;
    }
  });
  if (found) return found;
  const u = unwrap(n);
  return u.type === 'Identifier' ? u.name : null;
}

function attr(el: t.JSXElement, name: string): t.Node | null | undefined {
  for (const a of el.openingElement.attributes) {
    if (a.type === 'JSXAttribute' && a.name.type === 'JSXIdentifier' && a.name.name === name) {
      if (!a.value) return { type: 'BooleanLiteral', value: true } as t.BooleanLiteral;
      return a.value.type === 'JSXExpressionContainer' ? (a.value.expression as t.Node) : a.value;
    }
  }
  return undefined;
}

/** Where a component used in `file` is defined (follows imports and `lazy(() => import(...))`). */
function componentFile(index: ModuleIndex, file: string, name: string): string | undefined {
  const mod = index.modules.get(file);
  const root = name.split('.')[0]!;
  const binding = mod?.imports.get(root);
  if (binding) return index.resolve(file, binding.source) ?? undefined;
  const decl = mod?.decls.get(root);
  if (decl?.node) {
    let lazyImport: string | null = null;
    walk(decl.node, (n) => {
      if (n.type === 'CallExpression' && n.callee.type === 'Import')
        lazyImport = stringValue(n.arguments[0]);
    });
    if (lazyImport) return index.resolve(file, lazyImport) ?? undefined;
    return file;
  }
  return undefined;
}

export function extractPages(index: ModuleIndex, files: string[]): Page[] {
  const pages = new Map<string, Page>();
  const add = (file: string, path: string, comp: string | null, at: t.Node) => {
    if (!comp) return;
    const id = stableId('p', path, comp, file, lineOf(at));
    const location: SourceRef = { file, line: lineOf(at) };
    pages.set(id, {
      id,
      path,
      component: comp,
      componentFile: componentFile(index, file, comp),
      location,
    });
  };

  for (const file of files) {
    const mod = index.modules.get(file);
    if (!mod) continue;

    const visitJsx = (el: t.JSXElement, parent: string) => {
      const pathAttr = stringValue(attr(el, 'path'), mod.consts);
      const isIndex = attr(el, 'index') !== undefined;
      const path =
        pathAttr === null
          ? parent
          : pathAttr.startsWith('/')
            ? joinPaths(pathAttr)
            : joinPaths(parent, pathAttr);
      const comp =
        innerComponent(attr(el, 'element')) ??
        innerComponent(attr(el, 'component')) ??
        innerComponent(attr(el, 'Component')) ??
        innerComponent(attr(el, 'render'));
      if (pathAttr !== null || isIndex) add(file, path, comp, el);
      for (const child of el.children) {
        if (child.type === 'JSXElement' && isRouteTag(child)) visitJsx(child, path);
      }
    };

    const visitObjects = (arr: t.ArrayExpression, parent: string) => {
      for (const e of arr.elements) {
        const o = e ? unwrap(e as t.Node) : null;
        if (o?.type !== 'ObjectExpression') continue;
        const get = (k: string) =>
          (
            o.properties.find((p) => p.type === 'ObjectProperty' && keyName(p.key) === k) as
              t.ObjectProperty | undefined
          )?.value as t.Node | undefined;
        const raw = stringValue(get('path'), mod.consts);
        const path =
          raw === null ? parent : raw.startsWith('/') ? joinPaths(raw) : joinPaths(parent, raw);
        const comp =
          innerComponent(get('element')) ??
          innerComponent(get('Component')) ??
          innerComponent(get('component'));
        if (raw !== null || get('index')) add(file, path, comp, o);
        const children = get('children');
        if (children && unwrap(children).type === 'ArrayExpression')
          visitObjects(unwrap(children) as t.ArrayExpression, path);
      }
    };

    const isRouteConfig = (arr: t.ArrayExpression) =>
      arr.elements.some((e) => {
        const o = e ? unwrap(e as t.Node) : null;
        if (o?.type !== 'ObjectExpression') return false;
        const keys = o.properties.map((p) => (p.type === 'ObjectProperty' ? keyName(p.key) : null));
        return (
          keys.includes('path') &&
          keys.some(
            (k) => k === 'element' || k === 'Component' || k === 'component' || k === 'children',
          )
        );
      });

    walk(mod.ast.program, (n, ancestors) => {
      if (n.type === 'JSXElement' && isRouteTag(n)) {
        const nested = ancestors.some((a) => a.type === 'JSXElement' && isRouteTag(a));
        if (!nested) visitJsx(n, '/');
        return 'skip';
      }
      if (n.type === 'ArrayExpression' && isRouteConfig(n)) {
        visitObjects(n, '/');
        return 'skip';
      }
    });
  }
  return [...pages.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Capitalised functions/arrow functions that return JSX. */
export function extractComponents(index: ModuleIndex, files: string[], limit = 2000): Component[] {
  const out: Component[] = [];
  for (const file of files) {
    const mod = index.modules.get(file);
    if (!mod) continue;
    for (const [name, decl] of mod.decls) {
      if (!/^[A-Z]/.test(name) || !decl.node) continue;
      const node = unwrap(decl.node);
      const isFn =
        node.type === 'FunctionDeclaration' ||
        node.type === 'ArrowFunctionExpression' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ClassDeclaration' ||
        (node.type === 'CallExpression' && node.arguments.some((a) => /Function/.test(a.type))); // memo(() => ...)
      if (isFn && containsJsx(node)) out.push({ name, location: { file, line: decl.line } });
      if (out.length >= limit) return out;
    }
  }
  return out;
}
