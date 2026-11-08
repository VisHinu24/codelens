'use strict';
/**
 * Seed data helper, run inside the sandbox from the backend folder (so the project's own
 * mongoose / mongodb driver is used, matching the sandbox MongoDB version).
 *
 *   count     documents per collection in every database (before and after seeding)
 *   generate  a few documents per Mongoose model, for models whose collection is empty:
 *               1. load the project's model files and build documents from each schema
 *                  (enums, min/max, lengths, refs between seeded documents); `Model.create`
 *                  runs the project's validation and hooks (e.g. password hashing); a document
 *                  the schema rejects is inserted raw instead
 *               2. if no model file loads, build documents from the static field list instead
 *
 * Env: CODELENS_SEED_MODE, CODELENS_SEED_URL (sandbox MongoDB, with database), CODELENS_SEED_MODELS
 * (JSON [{name, file, fields}]), CODELENS_SEED_PER_MODEL, CODELENS_SEED_OUT (result JSON file).
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { pathToFileURL } = require('url');

const env = process.env;
const MODE = env.CODELENS_SEED_MODE || 'count';
const URL_ = env.CODELENS_SEED_URL || 'mongodb://mongo:27017/codelens';
const MODELS = JSON.parse(env.CODELENS_SEED_MODELS || '[]');
const PER_MODEL = Number(env.CODELENS_SEED_PER_MODEL || 2);
const OUT = env.CODELENS_SEED_OUT || '/tmp/.codelens-seed.json';

const projectRequire = Module.createRequire(path.join(process.cwd(), 'noop.js'));
const tryRequire = (req, name) => {
  try {
    return req(name);
  } catch (e) {
    return null;
  }
};
const exit = (global.__codelensExit || process.exit).bind(process);
const result = { mode: MODE, models: [], loadErrors: [], counts: null, error: null };
const write = () => {
  try {
    fs.writeFileSync(OUT, JSON.stringify(result));
  } catch (e) {}
};
const short = (e) => String((e && e.message) || e).slice(0, 300);
const timeout = (p, ms, what) =>
  Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error(what + ' timed out')), ms)),
  ]);

function driver() {
  const direct = tryRequire(projectRequire, 'mongodb');
  if (direct) return direct;
  try {
    return Module.createRequire(projectRequire.resolve('mongoose'))('mongodb');
  } catch (e) {
    return null;
  }
}

async function withClient(fn) {
  const mongodb = driver();
  if (!mongodb) throw new Error('no MongoDB driver found in the project');
  const base = URL_.replace(/\/[^/]*$/, '/');
  const major = Number(
    String((tryRequire(projectRequire, 'mongodb/package.json') || {}).version || '4').split('.')[0],
  );
  const client = await timeout(
    mongodb.MongoClient.connect(base, major <= 3 ? { useUnifiedTopology: true } : {}),
    20000,
    'connecting to MongoDB',
  );
  try {
    return await fn(client, mongodb);
  } finally {
    await client.close().catch(() => {});
  }
}

async function count() {
  return withClient(async (client) => {
    const out = {};
    const dbs = await client.db('admin').admin().listDatabases();
    for (const d of dbs.databases || []) {
      if (['admin', 'local', 'config'].includes(d.name)) continue;
      const db = client.db(d.name);
      const colls = await db.listCollections().toArray();
      for (const c of colls) {
        if (c.name.startsWith('system.')) continue;
        out[d.name + '.' + c.name] = await db.collection(c.name).countDocuments({});
      }
    }
    return out;
  });
}

// ---------------------------------------------------------------------------------------------
// Values

const num = (v) => (Array.isArray(v) ? v[0] : v);
const last = (p) => p.split('.').pop().toLowerCase();

function stringFor(field, i, o) {
  const name = last(field);
  let v;
  if (/e-?mail/.test(name)) v = 'codelens.seed' + (i + 1) + '@example.com';
  else if (/password|passwd|pwd/.test(name)) v = 'Codelens#Seed123';
  else if (/phone|mobile|contact|tel/.test(name)) v = '98765432' + String(10 + i).slice(-2);
  else if (/url|image|img|avatar|photo|picture|thumbnail|logo|banner|cover|link|src/.test(name))
    v = 'https://example.com/codelens/' + name + '-' + (i + 1) + '.png';
  else if (/username|handle|login/.test(name)) v = 'codelens_user' + (i + 1);
  else if (/slug/.test(name)) v = 'sample-' + name + '-' + (i + 1);
  else if (/role/.test(name)) v = 'user';
  else if (/color|colour/.test(name)) v = '#336699';
  else if (/zip|pin|postal/.test(name)) v = '56000' + i;
  else v = 'Sample ' + field.split('.').pop() + ' ' + (i + 1);
  o = o || {};
  const max = num(o.maxlength !== undefined ? o.maxlength : o.maxLength);
  const min = num(o.minlength !== undefined ? o.minlength : o.minLength);
  if (typeof min === 'number' && v.length < min) v = v + 'x'.repeat(min - v.length);
  if (typeof max === 'number' && v.length > max) v = v.slice(0, max);
  if (o.lowercase) v = v.toLowerCase();
  if (o.uppercase) v = v.toUpperCase();
  return v;
}

function numberFor(i, o) {
  let v = i + 1;
  const min = num(o && o.min);
  const max = num(o && o.max);
  if (typeof min === 'number') v = Math.max(v, min);
  if (typeof max === 'number') v = Math.min(v, max);
  return v;
}

function setPath(doc, p, value) {
  const parts = p.split('.');
  let cur = doc;
  for (let k = 0; k < parts.length - 1; k++) {
    if (!cur[parts[k]] || typeof cur[parts[k]] !== 'object') cur[parts[k]] = {};
    cur = cur[parts[k]];
  }
  cur[parts[parts.length - 1]] = value;
}

// ---------------------------------------------------------------------------------------------
// Documents from a real Mongoose schema

function fromSchema(schema, i, ctx, depth) {
  const doc = {};
  schema.eachPath((p, type) => {
    if (p === '_id' || p === '__v' || p === 'createdAt' || p === 'updatedAt') return;
    const v = valueFor(p, type, i, ctx, depth);
    if (v !== undefined) setPath(doc, p, v);
  });
  return doc;
}

function valueFor(p, type, i, ctx, depth) {
  const o = type.options || {};
  if (o.default !== undefined) return undefined;
  const enums = type.enumValues || (o.enum && (Array.isArray(o.enum) ? o.enum : o.enum.values));
  if (Array.isArray(enums) && enums.length) return enums[i % enums.length];
  const inst = String(type.instance || '').toLowerCase();
  if (type.schema && depth < 2) {
    const sub = fromSchema(type.schema, i, ctx, depth + 1);
    return inst === 'array' || type.$isMongooseDocumentArray ? [sub] : sub;
  }
  switch (inst) {
    case 'string':
      return stringFor(p, i, o);
    case 'number':
      return numberFor(i, o);
    case 'date':
      return new Date();
    case 'boolean':
      return false;
    case 'decimal128':
      return '1.5';
    case 'objectid':
      return ctx.idFor(o.ref, i);
    case 'array': {
      const caster = type.$embeddedSchemaType || type.caster;
      if (!caster) return [];
      const v = valueFor(p, caster, i, ctx, depth + 1);
      return v === undefined ? [] : [v];
    }
    case 'mixed':
    case 'map':
      return o.required ? {} : undefined;
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Documents from the static field list (no model file could be loaded)

function fromFields(fields, i, ctx) {
  const doc = {};
  for (const f of fields) {
    if (['_id', '__v', 'createdAt', 'updatedAt'].includes(f.name)) continue;
    const t = String(f.type);
    const inner = (t.match(/^Array<(.+)>$/) || [])[1];
    const one = (type) => {
      switch (type) {
        case 'String':
          return stringFor(f.name, i);
        case 'Number':
          return i + 1;
        case 'Date':
          return new Date();
        case 'Boolean':
          return false;
        case 'ObjectId':
          return ctx.idFor(f.ref, i);
        default:
          return undefined;
      }
    };
    const v = inner ? [one(inner)].filter((x) => x !== undefined) : one(t);
    if (v !== undefined) setPath(doc, f.name, v);
  }
  return doc;
}

// ---------------------------------------------------------------------------------------------

async function load(file) {
  try {
    return require(file);
  } catch (e) {
    const esm =
      e &&
      (e.code === 'ERR_REQUIRE_ESM' ||
        e.code === 'ERR_REQUIRE_ASYNC_MODULE' ||
        /Cannot use import statement|Unexpected token 'export'/.test(String(e.message)));
    if (!esm) throw e;
    return import(pathToFileURL(file).href);
  }
}

function mongooseCopies() {
  const out = [];
  for (const file of Object.keys(require.cache)) {
    if (!/[\\/]mongoose[\\/](index|lib[\\/]index)\.js$/.test(file)) continue;
    const m = require.cache[file].exports;
    if (m && typeof m.modelNames === 'function' && !out.includes(m)) out.push(m);
  }
  const own = tryRequire(projectRequire, 'mongoose');
  if (own && !out.includes(own)) out.push(own);
  return out;
}

async function generate() {
  const files = [...new Set(MODELS.map((m) => m.file).filter(Boolean))];
  for (const f of files) {
    try {
      await timeout(load(f), 15000, 'loading ' + path.basename(f));
    } catch (e) {
      result.loadErrors.push({ file: f, error: short(e) });
    }
  }
  const copies = mongooseCopies();
  const loaded = [];
  for (const m of copies)
    for (const name of m.modelNames()) {
      const model = m.model(name);
      if (!model.baseModelName && !loaded.some((x) => x.name === name))
        loaded.push({ name, model, m });
    }

  // Ids decided up front, so documents can reference each other in any order.
  const ids = new Map();
  const ObjectId =
    (copies[0] && copies[0].Types.ObjectId) ||
    (() => {
      const d = driver();
      return d && (d.ObjectId || d.ObjectID);
    })();
  if (!ObjectId) throw new Error('neither mongoose nor the MongoDB driver could be loaded');
  const names = loaded.length ? loaded.map((x) => x.name) : MODELS.map((m) => m.name);
  for (const n of names)
    ids.set(
      n.toLowerCase(),
      Array.from({ length: PER_MODEL }, () => new ObjectId()),
    );
  const ctx = {
    idFor: (ref, i) => {
      const list = ref && ids.get(String(ref).toLowerCase());
      return list ? list[i % list.length] : new ObjectId();
    },
  };

  if (loaded.length) {
    for (const m of new Set(loaded.map((x) => x.m))) {
      if (m.connection.readyState !== 1)
        await timeout(m.connect(URL_), 20000, 'connecting mongoose');
    }
    for (const { name, model } of loaded) {
      const row = { name, collection: model.collection.name, inserted: 0, how: 'model' };
      result.models.push(row);
      try {
        if ((await timeout(model.countDocuments({}), 10000, 'counting')) > 0) {
          row.how = 'skipped';
          continue;
        }
        for (let i = 0; i < PER_MODEL; i++) {
          const doc = fromSchema(model.schema, i, ctx, 0);
          doc._id = ids.get(name.toLowerCase())[i];
          try {
            await timeout(model.create(doc), 10000, 'create');
          } catch (e) {
            row.how = 'raw';
            row.error = row.error || short(e);
            await timeout(model.collection.insertOne(doc), 10000, 'insert');
          }
          row.inserted++;
        }
      } catch (e) {
        row.error = short(e);
      }
    }
    for (const m of new Set(loaded.map((x) => x.m))) await m.disconnect().catch(() => {});
    return;
  }

  // No model loaded: static fields, raw inserts.
  const mongoose = copies[0];
  const pluralize =
    (mongoose && typeof mongoose.pluralize === 'function' && mongoose.pluralize()) ||
    ((s) => s.toLowerCase() + 's');
  const dbName = URL_.replace(/^.*\//, '') || 'codelens';
  await withClient(async (client) => {
    const db = client.db(dbName);
    for (const def of MODELS) {
      const collection = pluralize(def.name);
      const row = { name: def.name, collection, inserted: 0, how: 'raw' };
      result.models.push(row);
      try {
        if ((await db.collection(collection).countDocuments({})) > 0) {
          row.how = 'skipped';
          continue;
        }
        for (let i = 0; i < PER_MODEL; i++) {
          const doc = fromFields(def.fields || [], i, ctx);
          doc._id = ids.get(def.name.toLowerCase())[i];
          await db.collection(collection).insertOne(doc);
          row.inserted++;
        }
      } catch (e) {
        row.error = short(e);
      }
    }
  });
}

(async () => {
  try {
    if (MODE === 'generate') await generate();
    else result.counts = await count();
  } catch (e) {
    result.error = short(e);
  }
  write();
  exit(0);
})();
