/** Mongoose models: `mongoose.model('User', userSchema)` + `new Schema({...})` field definitions. */
import { stableId } from '@codelens/shared';
import type { ProjectManifest } from '@codelens/shared';
import { keyName, lineOf, memberPath, stringValue, unwrap, walk, type t } from './ast';
import type { ModuleIndex } from './modules';

type Model = ProjectManifest['models'][number];
type Field = Model['fields'][number];

const VALIDATOR_KEYS = [
  'required',
  'unique',
  'enum',
  'min',
  'max',
  'minlength',
  'maxlength',
  'minLength',
  'maxLength',
  'match',
  'validate',
  'trim',
  'lowercase',
  'uppercase',
];

function typeName(n: t.Node | null | undefined): string {
  if (!n) return 'Mixed';
  const node = unwrap(n);
  const path = memberPath(node);
  if (path) {
    const last = path.split('.').pop()!;
    return last === 'ObjectID' ? 'ObjectId' : last;
  }
  if (node.type === 'ArrayExpression') {
    const inner = node.elements[0];
    return `Array<${inner ? typeName(inner.type === 'ObjectExpression' ? (prop(inner, 'type') ?? inner) : inner) : 'Mixed'}>`;
  }
  if (node.type === 'ObjectExpression')
    return prop(node, 'type') ? typeName(prop(node, 'type')) : 'Object';
  if (node.type === 'NewExpression' || node.type === 'CallExpression') return 'Subdocument';
  return 'Mixed';
}

function prop(obj: t.Node, name: string): t.Node | null {
  const o = unwrap(obj);
  if (o.type !== 'ObjectExpression') return null;
  for (const p of o.properties) {
    if (p.type === 'ObjectProperty' && keyName(p.key) === name) return p.value as t.Node;
  }
  return null;
}

const truthy = (n: t.Node | null) => {
  if (!n) return false;
  const u = unwrap(n);
  if (u.type === 'BooleanLiteral') return u.value;
  if (u.type === 'ArrayExpression') return truthy(u.elements[0] as t.Node | null); // [true, 'msg']
  return u.type !== 'NullLiteral'; // functions / expressions: assume true
};

/** Literal enum values: `enum: ['a', 'b']` or `enum: { values: ['a', 'b'] }`. */
function enumValues(n: t.Node | null): string[] {
  if (!n) return [];
  let node = unwrap(n);
  if (node.type === 'ObjectExpression') {
    const v = prop(node, 'values');
    if (!v) return [];
    node = unwrap(v);
  }
  if (node.type !== 'ArrayExpression') return [];
  return node.elements
    .map((e) => (e ? stringValue(e as t.Node) : null))
    .filter((v): v is string => typeof v === 'string')
    .slice(0, 50);
}

function fieldsOf(def: t.ObjectExpression, prefix = '', depth = 0): Field[] {
  const out: Field[] = [];
  for (const p of def.properties) {
    if (p.type !== 'ObjectProperty') continue;
    const name = keyName(p.key);
    if (!name) continue;
    const full = prefix ? `${prefix}.${name}` : name;
    const value = unwrap(p.value as t.Node);
    // Nested plain object without a `type`: a group of sub-fields.
    if (value.type === 'ObjectExpression' && !prop(value, 'type') && depth < 3) {
      const nested = fieldsOf(value, full, depth + 1);
      if (nested.length) {
        out.push(...nested);
        continue;
      }
    }
    const spec = value.type === 'ObjectExpression' ? value : null;
    const arraySpec =
      value.type === 'ArrayExpression' && value.elements[0]?.type === 'ObjectExpression'
        ? (value.elements[0] as t.ObjectExpression)
        : null;
    const opts = spec ?? arraySpec;
    const ref = opts ? stringValue(prop(opts, 'ref')) : null;
    const values = opts ? enumValues(prop(opts, 'enum')) : [];
    out.push({
      name: full,
      type: typeName(value),
      required: opts ? truthy(prop(opts, 'required')) : false,
      unique: opts ? truthy(prop(opts, 'unique')) : false,
      ...(ref ? { ref } : {}),
      ...(values.length ? { enum: values } : {}),
      validators: opts
        ? VALIDATOR_KEYS.filter((k) => k !== 'required' && k !== 'unique' && prop(opts, k))
        : [],
    });
  }
  return out;
}

const isSchemaCtor = (n: t.Node) => {
  const node = unwrap(n);
  if (node.type !== 'NewExpression' && node.type !== 'CallExpression') return false;
  const path = memberPath(node.callee);
  return path === 'Schema' || !!path?.endsWith('.Schema');
};

function schemaInfo(node: t.Node) {
  const call = unwrap(node) as t.NewExpression | t.CallExpression;
  const def = call.arguments[0] ? unwrap(call.arguments[0] as t.Node) : null;
  const opts = call.arguments[1] ? (call.arguments[1] as t.Node) : null;
  const fields = def?.type === 'ObjectExpression' ? fieldsOf(def) : [];
  if (opts && truthy(prop(opts, 'timestamps'))) {
    fields.push(
      { name: 'createdAt', type: 'Date', required: false, unique: false, validators: [] },
      { name: 'updatedAt', type: 'Date', required: false, unique: false, validators: [] },
    );
  }
  return fields;
}

export function extractModels(index: ModuleIndex, files: string[]): Model[] {
  // Schemas by file + variable name.
  const schemas = new Map<string, Field[]>();
  for (const file of files) {
    const mod = index.modules.get(file);
    if (!mod) continue;
    walk(mod.ast.program, (n) => {
      if (
        n.type === 'VariableDeclarator' &&
        n.id.type === 'Identifier' &&
        n.init &&
        isSchemaCtor(n.init)
      ) {
        schemas.set(`${file}#${n.id.name}`, schemaInfo(n.init));
      }
    });
  }

  const schemaFor = (file: string, n: t.Node): Field[] => {
    const node = unwrap(n);
    if (isSchemaCtor(node)) return schemaInfo(node);
    if (node.type !== 'Identifier') return [];
    const local = schemas.get(`${file}#${node.name}`);
    if (local) return local;
    const binding = index.modules.get(file)?.imports.get(node.name);
    const target = binding ? index.resolve(file, binding.source) : null;
    const found = target && binding ? index.findExport(target, binding.imported) : null;
    return (found?.entry.local && schemas.get(`${found.file}#${found.entry.local}`)) || [];
  };

  const models = new Map<string, Model>();
  for (const file of files) {
    const mod = index.modules.get(file);
    if (!mod) continue;
    walk(mod.ast.program, (n) => {
      if (n.type !== 'CallExpression') return;
      const callee = memberPath(n.callee);
      if (!callee || !(callee === 'model' || callee.endsWith('.model'))) return;
      const name = stringValue(n.arguments[0], mod.consts);
      const schemaArg = n.arguments[1];
      if (!name || !schemaArg) return; // mongoose.model('User') is a lookup, not a definition
      const id = stableId('m', name);
      if (models.has(id)) return;
      models.set(id, {
        id,
        name,
        fields: schemaFor(file, schemaArg as t.Node),
        location: { file, line: lineOf(n) },
      });
    });
  }
  return [...models.values()].sort((a, b) => a.name.localeCompare(b.name));
}
