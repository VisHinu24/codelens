/**
 * M5 API test runner. Runs inside the sandbox next to the backend (no shim: plain node).
 *
 * Reads a plan written by the host (`CODELENS_API_PLAN`): routes in order, each with its cases
 * (valid + negatives). It
 *   1. snapshots the sandbox database (a few documents per collection: real ids, valid values),
 *   2. registers a test user, promotes it (admin flag / role) and logs in, keeping the token
 *      and cookies,
 *   3. sends every case and appends one trace per request to `traces` (JSONL): request, status,
 *      latency, response shape, password leaks, and what the server logged meanwhile.
 *
 * If the backend dies, it stops and says on which request (`crashedOn`); the host restarts the
 * backend and runs it again for the remaining routes. Node 14+ (http module only).
 */
const fs = require('fs');
const http = require('http');
const { short, projectRequireFrom, mongoDriver, textKind } = require('./util.cjs');

const PLAN = JSON.parse(fs.readFileSync(process.env.CODELENS_API_PLAN, 'utf8'));
const out = {
  auth: {
    registered: null,
    loggedIn: null,
    tokenFrom: null,
    cookies: false,
    promoted: null,
    userId: null,
    email: null,
  },
  collections: [],
  done: [],
  crashedOn: null,
  error: null,
};
const write = () => fs.writeFileSync(PLAN.out, JSON.stringify(out));

// ---------------------------------------------------------------------------------------------
// Database snapshot

const projectRequire = projectRequireFrom(PLAN.cwd || process.cwd());
const driver = () => mongoDriver(projectRequire);

const samples = new Map(); // collection -> docs (JSON-safe)
let db = null;
let client = null;
const ObjectIdLike = (v) =>
  v && typeof v === 'object' && v._bsontype && /^ObjectI[dD]$/.test(v._bsontype);
function plain(v, depth) {
  if (depth > 6) return undefined;
  if (v === null || v === undefined) return v;
  if (ObjectIdLike(v)) return String(v.toHexString ? v.toHexString() : v);
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map((x) => plain(x, depth + 1));
  if (typeof v === 'object') {
    if (v._bsontype) return String(v);
    const o = {};
    for (const k of Object.keys(v)) o[k] = plain(v[k], depth + 1);
    return o;
  }
  return v;
}

async function snapshot() {
  if (!PLAN.mongoUrl) return;
  const d = driver();
  if (!d)
    throw new Error(
      'neither mongodb nor mongoose could be loaded from ' + (PLAN.cwd || process.cwd()),
    );
  const MongoClient = d.MongoClient;
  client = new MongoClient(PLAN.mongoUrl, { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  db = client.db();
  const cols = await db.listCollections().toArray();
  for (const c of cols) {
    if (c.name.startsWith('system.')) continue;
    const docs = await db.collection(c.name).find({}).limit(3).toArray();
    samples.set(
      c.name,
      docs.map((x) => plain(x, 0)),
    );
    out.collections.push({ name: c.name, sampled: docs.length });
  }
}

const lower = (s) => String(s || '').toLowerCase();
function collectionFor(model) {
  if (!model) return null;
  const n = lower(model);
  const names = [...samples.keys()];
  const plural = n.endsWith('y') ? n.slice(0, -1) + 'ies' : n.endsWith('s') ? n + 'es' : n + 's';
  for (const c of [plural, n + 's', n, n + 'es']) if (names.includes(c)) return c;
  return names.find((c) => c.replace(/[_-]/g, '') === plural.replace(/[_-]/g, '')) || null;
}
const sampleOf = (model) => {
  const c = collectionFor(model);
  const docs = c ? samples.get(c) : null;
  return docs && docs.length ? docs[0] : null;
};

// ---------------------------------------------------------------------------------------------
// Values

const created = new Map(); // model (lowercase) -> id created by a POST in this run
let counter = 0;

const API_TEXT = {
  email: () => `codelens.api.${PLAN.nonce}.${++counter}@example.com`,
  password: () => PLAN.password,
  phone: () => '98765' + String(43210 + counter).slice(-5),
  url: (n) => 'https://example.com/codelens/' + n + '.png',
  username: () => `codelens_${PLAN.nonce}_${++counter}`,
  slug: () => `codelens-${PLAN.nonce}-${++counter}`,
};

function stringFor(name) {
  const n = lower(name);
  if (/confirm.*pass|pass.*confirm|repeat.*pass|password2|cpassword/.test(n)) return PLAN.password;
  const kind = textKind(n);
  if (kind && kind !== 'role' && kind !== 'color' && kind !== 'zip') return API_TEXT[kind](n);
  if (n === 'role') return 'user';
  if (/date|deadline|dob|birth|time|at$/.test(n)) return new Date().toISOString();
  if (kind === 'color') return '#336699';
  if (kind === 'zip') return '560001';
  if (/^(q|query|search|keyword|term|filter)$/.test(n)) return 'sample';
  if (/^sort/.test(n)) return 'createdAt';
  if (/^(page)$/.test(n)) return 1;
  if (/^(limit|size|per_?page|pagesize|count)$/.test(n)) return 10;
  if (/(price|amount|qty|quantity|age|rating|stock|count|total|number|score|year)/.test(n))
    return 5;
  if (/^(is|has)[A-Z_]|^(active|enabled|done|completed|published|status)$/.test(name)) return true;
  return `Sample ${name} ${PLAN.nonce}`;
}

function valueFor(field) {
  const t = String(field.type || '');
  if (field.enum && field.enum.length) return field.enum[0];
  if (field.ref) return idFor(field.ref);
  if (/^Array/.test(t)) {
    const inner = (t.match(/^Array<(.+)>$/) || [])[1];
    if (field.ref || inner === 'ObjectId') return [idFor(field.ref)].filter(Boolean);
    return inner === 'String' ? [stringFor(field.name)] : [];
  }
  switch (t) {
    case 'Number':
      return typeof stringFor(field.name) === 'number' ? stringFor(field.name) : 5;
    case 'Boolean':
      return false;
    case 'Date':
      return new Date().toISOString();
    case 'ObjectId':
      return idFor(field.ref);
    case 'Mixed':
    case 'Map':
      return {};
    default:
      return stringFor(field.name);
  }
}

function idFor(model) {
  if (!model) return null;
  if (lower(model) === lower(PLAN.userModel) && out.auth.userId) return out.auth.userId;
  if (created.has(lower(model))) return created.get(lower(model));
  const s = sampleOf(model);
  return s && s._id ? s._id : null;
}

function fresh(field, v) {
  // Unique fields must not collide with seeded documents or earlier requests.
  if (typeof v !== 'string') return v;
  if (/e-?mail/i.test(field)) return `codelens.api.${PLAN.nonce}.${++counter}@example.com`;
  return `${v}-${PLAN.nonce}${++counter}`;
}

function buildBody(r) {
  const body = {};
  const base = r.model ? sampleOf(r.model) : null;
  const fields = r.body;
  for (const f of fields) {
    let v;
    if (base && base[f.name] !== undefined && !/password|passwd|pwd/i.test(f.name))
      v = base[f.name];
    if (v === undefined || v === null) v = valueFor(f);
    if (v === null || v === undefined) continue;
    if (f.unique) v = fresh(f.name, v);
    if (f.ref && !Array.isArray(v)) v = idFor(f.ref) || v;
    body[f.name] = v;
  }
  return body;
}

function credentialsFor(r) {
  const body = {};
  for (const f of r.body) {
    const n = lower(f.name);
    if (/password|passwd|pwd/.test(n)) body[f.name] = PLAN.password;
    else if (/e-?mail|identifier|login|credential/.test(n)) body[f.name] = out.auth.email;
    else if (/user|name|handle/.test(n)) body[f.name] = out.auth.username || out.auth.email;
    else body[f.name] = valueFor(f);
  }
  if (!r.body.length) {
    body.email = out.auth.email;
    body.password = PLAN.password;
  }
  return body;
}

// ---------------------------------------------------------------------------------------------
// Auth state

let token = null;
const jar = new Map();
function authHeaders() {
  const h = {};
  if (token) {
    h.authorization = 'Bearer ' + token;
    h['x-auth-token'] = token;
    h['x-access-token'] = token;
    h.token = token;
  }
  const cookies = [...jar.entries()].map(([k, v]) => k + '=' + v);
  if (token && !jar.size)
    cookies.push('token=' + token, 'jwt=' + token, 'accessToken=' + token, 'access_token=' + token);
  if (cookies.length) h.cookie = cookies.join('; ');
  return h;
}

const JWT = /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/;
function findToken(v, depth) {
  if (!v || depth > 5) return null;
  if (typeof v === 'string') return JWT.test(v) ? v : null;
  if (typeof v !== 'object') return null;
  for (const k of ['token', 'accessToken', 'access_token', 'jwt', 'authToken', 'idToken']) {
    if (typeof v[k] === 'string' && v[k].length > 10) return v[k];
  }
  for (const k of Object.keys(v)) {
    const t = findToken(v[k], depth + 1);
    if (t) return t;
  }
  return null;
}
function findId(v, depth) {
  if (!v || typeof v !== 'object' || depth > 4) return null;
  for (const k of ['_id', 'id'])
    if (typeof v[k] === 'string' && /^[0-9a-f]{24}$/i.test(v[k])) return v[k];
  for (const k of Object.keys(v)) {
    const id = findId(v[k], depth + 1);
    if (id) return id;
  }
  return null;
}
function keepCookies(headers) {
  const set = headers['set-cookie'];
  if (!set) return;
  for (const c of [].concat(set)) {
    const m = String(c).match(/^([^=;\s]+)=([^;]*)/);
    if (m && m[2]) jar.set(m[1], m[2]);
  }
}

// ---------------------------------------------------------------------------------------------
// Responses

function shape(v, depth) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1)] : [];
  if (typeof v === 'object') {
    if (depth >= 3) return 'object';
    const o = {};
    for (const k of Object.keys(v).slice(0, 25)) o[k] = shape(v[k], depth + 1);
    return o;
  }
  return typeof v;
}

const PASSWORD_KEY =
  /^(password|passwd|pwd|hashedPassword|passwordHash|hash_?password|password_?hash)$/i;
const BCRYPT = /^\$2[aby]?\$\d{2}\$/;
function leaks(v, at, found, depth) {
  if (v === null || v === undefined || depth > 8 || found.length > 5) return found;
  if (typeof v === 'string') {
    if (BCRYPT.test(v) || v === PLAN.password) found.push(at || '(body)');
    return found;
  }
  if (typeof v !== 'object') return found;
  for (const k of Object.keys(v)) {
    const p = at ? at + '.' + k : k;
    // A real value has no spaces ("is required" messages do), unless it is a bcrypt hash.
    if (
      PASSWORD_KEY.test(k) &&
      typeof v[k] === 'string' &&
      v[k] &&
      (!/\s/.test(v[k]) || BCRYPT.test(v[k]))
    )
      found.push(p);
    else leaks(v[k], p, found, depth + 1);
  }
  return found;
}

const REDACT = (h) => {
  const o = Object.assign({}, h);
  for (const k of ['authorization', 'x-auth-token', 'x-access-token', 'token'])
    if (o[k]) o[k] = k === 'authorization' ? 'Bearer <test-user token>' : '<test-user token>';
  if (o.cookie) o.cookie = o.cookie.replace(/=([^;]+)/g, '=<redacted>');
  return o;
};

// ---------------------------------------------------------------------------------------------
// Server-side signals between requests

const offsets = { shim: 0, app: 0 };
function readNew(file, key) {
  try {
    const size = fs.statSync(file).size;
    if (size < offsets[key]) offsets[key] = 0;
    if (size === offsets[key]) return '';
    const fd = fs.openSync(file, 'r');
    const len = Math.min(size - offsets[key], 200000);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    offsets[key] = size;
    return buf.toString('utf8');
  } catch (e) {
    return '';
  }
}
const ERROR_LINE =
  /\b(Unhandled|uncaught|[A-Z]\w*Error\b|Error:|ECONNREFUSED|E11000|Cast to|ValidationError|Cannot read propert|is not defined|is not a function)/;
function serverSignals() {
  const events = [];
  for (const line of readNew(PLAN.shimLog, 'shim').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.ev === 'uncaught' || e.ev === 'unhandled_rejection')
        events.push({ kind: e.ev, message: String(e.message || '').slice(0, 1200) });
    } catch (err) {
      // partial line
    }
  }
  // eslint-disable-next-line no-control-regex
  const logText = readNew(PLAN.appLog, 'app').replace(/\x1b\[[0-9;]*m/g, '');
  const lines = logText.split('\n');
  const errorLines = [];
  for (let i = 0; i < lines.length && errorLines.length < 25; i++) {
    if (ERROR_LINE.test(lines[i]) || (errorLines.length && /^\s+at /.test(lines[i])))
      errorLines.push(lines[i].slice(0, 400));
  }
  if (/UnhandledPromiseRejection|unhandledRejection|Unhandled promise rejection/i.test(logText))
    events.push({
      kind: 'unhandled_rejection',
      message: errorLines.slice(0, 4).join('\n') || 'Unhandled promise rejection',
    });
  return { events, logLines: errorLines };
}
const exited = () => {
  try {
    return fs.existsSync(PLAN.exitFile) && fs.readFileSync(PLAN.exitFile, 'utf8').trim() !== '';
  } catch (e) {
    return false;
  }
};

// ---------------------------------------------------------------------------------------------
// HTTP

function send(method, url, headers, body) {
  return new Promise((resolve) => {
    const u = new URL(url, PLAN.base);
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const h = Object.assign({ accept: 'application/json, text/plain, */*' }, headers);
    if (data) {
      h['content-type'] = 'application/json';
      h['content-length'] = data.length;
    }
    const t0 = Date.now();
    const req = http.request(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= 2000000) chunks.push(c);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            ms: Date.now() - t0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
            size,
          }),
        );
        res.on('error', (e) => resolve({ error: short(e), ms: Date.now() - t0 }));
      },
    );
    req.setTimeout(PLAN.requestTimeoutMs, () => {
      req.destroy(new Error('no response within ' + PLAN.requestTimeoutMs / 1000 + ' s'));
    });
    req.on('error', (e) => resolve({ error: short(e), code: e.code, ms: Date.now() - t0 }));
    if (data) req.write(data);
    req.end();
  });
}

const BAD_ID = 'codelens-invalid-id';
function urlFor(r, kase) {
  let p = r.url;
  for (const param of r.params) {
    let v;
    if (kase.kind === 'bad_id' && param.kind === 'id') v = BAD_ID;
    else if (param.kind === 'id')
      v = idFor(param.model) || idFor(r.model) || '000000000000000000000000';
    else {
      const s = sampleOf(param.model || r.model);
      v =
        s && s[param.name] !== undefined
          ? s[param.name]
          : param.name === 'userId'
            ? out.auth.userId
            : 'codelens';
    }
    p = p.replace(':' + param.name, encodeURIComponent(String(v)));
  }
  const q = r.query.map((n) => {
    const v = /id$/i.test(n) ? idFor(r.model) || 'codelens' : stringFor(n);
    return encodeURIComponent(n) + '=' + encodeURIComponent(String(v));
  });
  return q.length ? p + '?' + q.join('&') : p;
}

let lastRegisterBody = null;
function requestFor(r, kase) {
  const method = r.method === 'ALL' ? 'GET' : r.method;
  const hasBody =
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && (r.body.length || method !== 'DELETE');
  let body;
  if (hasBody) {
    if (r.role === 'login') body = credentialsFor(r);
    else if (r.role === 'register' && kase.kind === 'duplicate' && lastRegisterBody)
      body = JSON.parse(JSON.stringify(lastRegisterBody));
    else body = buildBody(r);
    if (r.role === 'register' && kase.kind === 'valid') {
      for (const k of Object.keys(body)) {
        if (/e-?mail/i.test(k)) body[k] = out.auth.email;
        if (/username|handle/i.test(k)) body[k] = out.auth.username;
      }
    }
    if (kase.kind === 'missing_field' && kase.field) delete body[kase.field];
    if (kase.kind === 'wrong_type' && kase.field)
      body[kase.field] = kase.value === 'object' ? { $ne: null } : 'codelens-not-a-' + kase.value;
    if (kase.kind === 'wrong_password') {
      for (const k of Object.keys(body))
        if (/password|passwd|pwd/i.test(k)) body[k] = 'Wrong#Password999';
    }
  }
  const headers = kase.kind === 'no_auth' ? {} : authHeaders();
  return { method, url: urlFor(r, kase), headers, body };
}

/** Marks the last stored trace as the one that killed the server (it died after answering). */
function blameLast() {
  try {
    const lines = fs.readFileSync(PLAN.traces, 'utf8').split('\n');
    let i = lines.length - 1;
    while (i >= 0 && !lines[i].trim()) i--;
    if (i < 0) return null;
    const t = JSON.parse(lines[i]);
    t.crashed = true;
    t.crashedAfterResponse = true;
    lines[i] = JSON.stringify(t);
    fs.writeFileSync(PLAN.traces, lines.join('\n'));
    return { routeId: t.routeId, case: t.case };
  } catch (e) {
    return null;
  }
}

class LateCrash extends Error {}

async function run(r, kase) {
  // The server died after answering the previous request: that request killed it.
  if (exited()) {
    const prev = blameLast();
    throw Object.assign(new LateCrash('server died after the previous request'), { prev });
  }
  serverSignals(); // drop anything logged before this request
  const req = requestFor(r, kase);
  const res = await send(req.method, req.url, req.headers, req.body);
  await new Promise((ok) => setTimeout(ok, 120)); // let the server flush its log
  const signals = serverSignals();
  let json;
  try {
    json = res.text ? JSON.parse(res.text) : undefined;
  } catch (e) {
    json = undefined;
  }
  const trace = {
    routeId: r.id,
    case: kase.kind,
    ...(kase.field ? { field: kase.field } : {}),
    at: new Date().toISOString(),
    request: { method: req.method, url: req.url, headers: REDACT(req.headers), body: req.body },
    response: res.error
      ? { error: res.error, ms: res.ms }
      : {
          status: res.status,
          ms: res.ms,
          contentType: String(res.headers['content-type'] || ''),
          size: res.size,
          shape: json === undefined ? (res.text ? 'text' : 'empty') : shape(json, 0),
          body: (res.text || '').slice(0, 1500),
          passwordLeaks: json === undefined ? [] : leaks(json, '', [], 0),
          setCookie: !!res.headers['set-cookie'],
        },
    server: signals,
  };
  if (exited()) {
    trace.crashed = true;
    if (!res.error) trace.crashedAfterResponse = true;
  }
  fs.appendFileSync(PLAN.traces, JSON.stringify(trace) + '\n');
  return { res, json, trace };
}

// ---------------------------------------------------------------------------------------------

async function auth() {
  out.auth.email = `codelens.api.${PLAN.nonce}@example.com`;
  out.auth.username = `codelens_${PLAN.nonce}`;
  const reg = PLAN.routes.find((r) => r.id === PLAN.auth.register);
  const login = PLAN.routes.find((r) => r.id === PLAN.auth.login);
  if (reg) {
    const { res, json, trace } = await run(reg, { kind: 'valid' });
    lastRegisterBody = trace.request.body;
    out.auth.registered = res.status || null;
    keepCookies(res.headers || {});
    const t = findToken(json, 0);
    if (t) {
      token = t;
      out.auth.tokenFrom = 'register';
    }
    const id = findId(json, 0);
    if (id) out.auth.userId = id;
    if (trace.crashed) return false;
  }
  // Promote the test user so admin-only routes can run too.
  if (!db && PLAN.userModel && reg) out.auth.promoteError = 'no database connection';
  if (db && PLAN.userModel) {
    const c = collectionFor(PLAN.userModel);
    if (!c && reg)
      out.auth.promoteError = `no collection for ${PLAN.userModel} (have: ${[...samples.keys()].join(', ')})`;
    if (c) {
      try {
        const u = await db.collection(c).findOne({ email: out.auth.email });
        if (!u && reg) out.auth.promoteError = `test user ${out.auth.email} not found in ${c}`;
        if (u) {
          out.auth.userId = out.auth.userId || String(u._id);
          if (PLAN.promote && Object.keys(PLAN.promote).length) {
            await db.collection(c).updateOne({ _id: u._id }, { $set: PLAN.promote });
            out.auth.promoted = PLAN.promote;
          }
        }
      } catch (e) {
        out.auth.promoteError = short(e);
      }
    }
  }
  if (login) {
    const { res, json, trace } = await run(login, { kind: 'valid' });
    out.auth.loggedIn = res.status || null;
    keepCookies(res.headers || {});
    const t = findToken(json, 0);
    if (t) {
      token = t;
      out.auth.tokenFrom = 'login';
    }
    if (trace.crashed) return false;
  }
  out.auth.cookies = jar.size > 0;
  if (!out.auth.tokenFrom && jar.size) out.auth.tokenFrom = 'cookie';
  return true;
}

(async () => {
  const stopAt = Date.now() + PLAN.budgetMs;
  try {
    try {
      await snapshot();
    } catch (e) {
      out.error = 'database snapshot: ' + short(e);
    }
    if (!(await auth())) {
      out.crashedOn = { routeId: PLAN.auth.login || PLAN.auth.register, case: 'valid' };
      return;
    }
    for (const r of PLAN.routes) {
      if (!PLAN.only.includes(r.id)) continue;
      if (Date.now() > stopAt) break;
      for (const kase of r.cases) {
        if ((r.role === 'register' || r.role === 'login') && kase.kind === 'valid') continue;
        const { res, json, trace } = await run(r, kase);
        if (trace.crashed) {
          out.crashedOn = { routeId: r.id, case: kase.kind };
          return;
        }
        // No token yet (login not found or failed): take one from any route that hands it out.
        if (!token && kase.kind === 'valid' && res.status >= 200 && res.status < 300) {
          const t = findToken(json, 0);
          if (t) {
            token = t;
            out.auth.tokenFrom = 'other';
            out.auth.tokenRoute = r.id;
          }
          keepCookies(res.headers || {});
        }
        if (kase.kind === 'valid' && res.status >= 200 && res.status < 300) {
          if (r.method === 'POST' && r.model) {
            const id = findId(json, 0);
            if (id) created.set(lower(r.model), id);
          }
          if (r.method === 'DELETE' && r.model) created.delete(lower(r.model));
        }
      }
      out.done.push(r.id);
    }
  } catch (e) {
    if (e instanceof LateCrash)
      out.crashedOn = e.prev || out.crashedOn || { routeId: null, case: 'valid' };
    else out.error = short(e);
  } finally {
    write();
    if (client) await client.close().catch(() => {});
    process.exit(0);
  }
})();
