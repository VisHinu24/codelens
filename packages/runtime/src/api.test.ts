import { analyzeProject, detectProject, memoryTree } from '@codelens/analyzers';
import { describe, expect, it } from 'vitest';
import { apiFindings } from './api-findings';
import {
  apiPlan,
  callablePath,
  findMethod,
  handlerSource,
  lastCallee,
  readsFrom,
} from './api-plan';
import { apiNotExecuted, judgeRoute, type ApiResult, type ApiTrace } from './api-test';

const pkg = (o: object) => JSON.stringify(o);
const files: Record<string, string> = {
  'package.json': pkg({
    name: 'shop',
    main: 'server.js',
    scripts: { start: 'node server.js' },
    dependencies: { express: '^4.18.0', mongoose: '^7.0.0', jsonwebtoken: '^9.0.0' },
  }),
  'server.js': `const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/users', require('./routes/users'));
app.use('/api/products', require('./routes/products'));
app.listen(process.env.PORT || 5000);
`,
  'routes/users.js': `const router = require('express').Router();
const { registerUser, loginUser, getMe } = require('../controllers/users');
const { protect } = require('../middleware/auth');
router.post('/', registerUser);
router.post('/login', loginUser);
router.get('/me', protect, getMe);
module.exports = router;
`,
  'routes/products.js': `const router = require('express').Router();
const { protect, admin } = require('../middleware/auth');
const c = require('../controllers/products');
router.get('/', c.list);
router.post('/', protect, admin, c.create);
router.get('/:id', c.getOne);
router.delete('/:id', protect, admin, c.remove);
module.exports = router;
`,
  'middleware/auth.js': `exports.protect = (req, res, next) => next();
exports.admin = (req, res, next) => next();
`,
  'controllers/users.js': `const User = require('../models/User');
const registerUser = async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ message: 'missing' });
  const user = await User.create({ name, email, password });
  res.status(201).json(user);
};
const loginUser = async (req, res) => {
  const { email, password } = req.body;
  const user = await User.findOne({ email });
  res.json({ token: 'x' });
};
const getMe = (req, res) => res.json(req.user);
module.exports = { registerUser, loginUser, getMe };
`,
  'controllers/products.js': `const Product = require('../models/Product');
exports.list = async (req, res) => {
  const { keyword } = req.query;
  res.json(await Product.find({}));
};
exports.create = async (req, res) => {
  const product = new Product(req.body);
  res.status(201).json(await product.save());
};
exports.getOne = async (req, res) => res.json(await Product.findById(req.params.id));
exports.remove = async (req, res) => {
  await Product.findByIdAndDelete(req.params.id);
  res.json({ ok: true });
};
`,
  'models/User.js': `const mongoose = require('mongoose');
const userSchema = new mongoose.Schema({
  name: { type: String, required: true },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  isAdmin: { type: Boolean, default: false },
});
module.exports = mongoose.model('User', userSchema);
`,
  'models/Product.js': `const mongoose = require('mongoose');
const productSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, required: true },
  price: { type: Number, required: true, min: 0 },
  category: { type: String, enum: ['books', 'games'], required: true },
});
module.exports = mongoose.model('Product', productSchema);
`,
  'client/package.json': pkg({
    name: 'client',
    dependencies: { react: '^18.0.0', axios: '^1.0.0' },
  }),
  'client/src/api.js': `import axios from 'axios';
export const list = () => axios.get('/api/products');
export const orders = () => axios.get('/api/orders');
`,
};

async function setup() {
  const tree = memoryTree(files);
  const detected = await detectProject(tree, { source: { type: 'zip' } });
  const { manifest } = await analyzeProject(tree, detected, {
    projectDir: '.',
    eslint: false,
    audit: false,
  });
  const read = (f: string) => tree.read(f);
  return { manifest, read, plan: await apiPlan(manifest, read) };
}

describe('handler reading', () => {
  it('finds body and query fields, by destructuring and member access', () => {
    const src = `async (req, res) => {
  const { name, email: mail, ...rest } = req.body;
  const page = req.query.page;
  if (req.body['price'] > 0) {}
}`;
    expect(readsFrom(src, 'body').sort()).toEqual(['email', 'name', 'price']);
    expect(readsFrom(src, 'query')).toEqual(['page']);
  });

  it('cuts the handler at its closing brace', () => {
    const text =
      'a\nconst f = (req, res) => {\n  if (x) { y(); }\n  res.json(1);\n};\nconst g = 2;\n';
    expect(handlerSource(text, 2).split('\n')).toHaveLength(4);
  });

  it('finds a class-method handler by the name in the route line', () => {
    expect(lastCallee("router.post('/signup', authController.postSignup);")).toBe('postSignup');
    expect(lastCallee("router.get('/me', protect, getMe)")).toBe('getMe');
    const cls =
      'class Auth {\n  async postSignup(req, res) {\n    let { name } = req.body;\n  }\n}';
    expect(findMethod(cls, 'postSignup')).toBe(2);
    expect(findMethod('exports.getMe = async (req, res) => {}', 'getMe')).toBe(1);
    expect(findMethod('const x = 1;', 'getMe')).toBeUndefined();
  });

  it('turns express paths into callable URLs', () => {
    expect(callablePath('/api/posts/:id?')).toBe('/api/posts/:id');
    expect(callablePath('/*')).toBe('/codelens-test');
    expect(callablePath('/files/:name(\\d+)')).toBeNull();
  });
});

describe('api plan', () => {
  it('finds the auth flow, protection and admin role, and orders routes', async () => {
    const { plan } = await setup();
    expect(plan.routes.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/users',
      'POST /api/users/login',
      'GET /api/products',
      'GET /api/users/me',
      'POST /api/products',
      'GET /api/products/:id',
      'DELETE /api/products/:id',
    ]);
    const by = (m: string, p: string) => plan.routes.find((r) => r.method === m && r.path === p)!;
    expect(by('POST', '/api/users')).toMatchObject({ role: 'register', model: 'User' });
    expect(by('POST', '/api/users/login').role).toBe('login');
    expect(plan.auth.register).toBe(by('POST', '/api/users').id);
    expect(plan.userModel).toBe('User');
    expect(plan.promote).toEqual({ isAdmin: true });
    expect(by('POST', '/api/products')).toMatchObject({
      protected: true,
      admin: true,
      wholesale: true,
    });
    expect(by('GET', '/api/products').protected).toBe(false);
    expect(by('GET', '/api/products').query).toEqual(['keyword']);
  });

  it('builds inputs from the handler, or the model when the body is passed on whole', async () => {
    const { plan } = await setup();
    const reg = plan.routes.find((r) => r.role === 'register')!;
    expect(reg.body.map((f) => [f.name, f.required, f.from])).toEqual([
      ['name', true, 'handler'],
      ['email', true, 'handler'],
      ['password', true, 'handler'],
    ]);
    expect(reg.body.find((f) => f.name === 'email')?.unique).toBe(true);
    const create = plan.routes.find((r) => r.method === 'POST' && r.path === '/api/products')!;
    expect(create.body.map((f) => f.name)).toEqual(['user', 'name', 'price', 'category']);
    expect(create.body.find((f) => f.name === 'category')?.enum).toEqual(['books', 'games']);
    const one = plan.routes.find((r) => r.path === '/api/products/:id' && r.method === 'GET')!;
    expect(one.params).toEqual([{ name: 'id', kind: 'id', model: 'Product' }]);
  });

  it('picks 2-3 negatives per route', async () => {
    const { plan } = await setup();
    const kinds = (m: string, p: string) =>
      plan.routes.find((r) => r.method === m && r.path === p)!.cases.map((c) => c.kind);
    expect(kinds('POST', '/api/users')).toEqual([
      'valid',
      'duplicate',
      'missing_field',
      'wrong_type',
    ]);
    expect(kinds('POST', '/api/users/login')).toEqual([
      'valid',
      'wrong_password',
      'missing_field',
      'wrong_type',
    ]);
    expect(kinds('POST', '/api/products')).toEqual([
      'valid',
      'no_auth',
      'missing_field',
      'wrong_type',
    ]);
    expect(kinds('DELETE', '/api/products/:id')).toEqual(['valid', 'no_auth', 'bad_id']);
    const price = plan.routes
      .find((r) => r.method === 'POST' && r.path === '/api/products')!
      .cases.find((c) => c.kind === 'wrong_type');
    expect(price).toMatchObject({ field: 'user', value: 'id' });
  });
});

const trace = (
  routeId: string,
  kase: ApiTrace['case'],
  status: number,
  extra: Partial<ApiTrace> & { body?: string; leaks?: string[] } = {},
): ApiTrace => ({
  routeId,
  case: kase,
  at: '2026-11-08T00:00:00.000Z',
  request: { method: 'GET', url: '/x', headers: {} },
  response: {
    status,
    ms: 12,
    contentType: 'application/json',
    size: 10,
    shape: { ok: 'boolean' },
    body: extra.body ?? '{"ok":true}',
    passwordLeaks: extra.leaks ?? [],
    setCookie: false,
  },
  server: { events: [], logLines: [] },
  ...extra,
});

describe('api plan: auth routes without telling names', () => {
  it('an inline POST taking password + email is the register route; /api/auth is login', async () => {
    const tree = memoryTree({
      'package.json': pkg({
        name: 'dev',
        main: 'server.js',
        dependencies: { express: '^4.18.0', mongoose: '^7.0.0' },
      }),
      'server.js': `const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/users', require('./routes/users'));
app.use('/api/auth', require('./routes/auth'));
app.listen(5000);
`,
      'routes/users.js': `const router = require('express').Router();
router.post('/', async (req, res) => {
  const { name, email, password } = req.body;
  res.json({ token: 'x' });
});
module.exports = router;
`,
      'routes/auth.js': `const router = require('express').Router();
router.post('/', async (req, res) => {
  const { email, password } = req.body;
  res.json({ token: 'x' });
});
module.exports = router;
`,
    });
    const detected = await detectProject(tree, { source: { type: 'zip' } });
    const { manifest } = await analyzeProject(tree, detected, {
      projectDir: '.',
      eslint: false,
      audit: false,
    });
    const plan = await apiPlan(manifest, (f) => tree.read(f));
    const role = (p: string) => plan.routes.find((r) => r.path === p)?.role;
    expect(role('/api/users')).toBe('register');
    expect(role('/api/auth')).toBe('login');
    expect(plan.routes.find((r) => r.path === '/api/users')?.cases.map((c) => c.kind)).toContain(
      'duplicate',
    );
  });
});

describe('judging routes', () => {
  it('pass, fail and not executed, with issues', async () => {
    const { plan } = await setup();
    const r = (m: string, p: string) => plan.routes.find((x) => x.method === m && x.path === p)!;
    const ctx = { hasToken: true, loginStatus: 200, notReached: 'Not reached.' };

    const del = r('DELETE', '/api/products/:id');
    const ok = judgeRoute(
      del,
      [trace(del.id, 'valid', 200), trace(del.id, 'no_auth', 401), trace(del.id, 'bad_id', 400)],
      ctx,
    );
    expect(ok).toMatchObject({ status: 'pass', reason: '', latencyMs: 12, issues: [] });

    const open = judgeRoute(
      del,
      [
        trace(del.id, 'valid', 200),
        trace(del.id, 'no_auth', 200),
        trace(del.id, 'bad_id', 500, { body: '{"message":"Cast to ObjectId failed"}' }),
      ],
      ctx,
    );
    expect(open.status).toBe('fail');
    expect(open.issues.map((i) => i.kind)).toEqual(['unprotected', 'server_error']);
    expect(open.issues[1]!.detail).toContain('Cast to ObjectId failed');

    const reg = r('POST', '/api/users');
    const leak = judgeRoute(
      reg,
      [trace(reg.id, 'valid', 201, { leaks: ['password'] }), trace(reg.id, 'duplicate', 201)],
      ctx,
    );
    expect(leak.status).toBe('fail');
    expect(leak.issues.map((i) => i.kind)).toEqual(['password_leak', 'duplicate_account']);

    const me = r('GET', '/api/users/me');
    expect(
      judgeRoute(me, [trace(me.id, 'valid', 401)], { ...ctx, hasToken: false, loginStatus: 404 }),
    ).toMatchObject({
      status: 'not_executed',
      reason: 'Needs a logged-in user (401); logging in the test user returned 404.',
    });
    expect(judgeRoute(me, [], ctx)).toMatchObject({
      status: 'not_executed',
      reason: 'Not reached.',
    });

    const login = r('POST', '/api/users/login');
    const bypass = judgeRoute(
      login,
      [
        trace(login.id, 'valid', 200),
        trace(login.id, 'wrong_type', 200, { body: '{"token":"eyJa.eyJb.c"}' }),
      ],
      ctx,
    );
    expect(bypass.issues.map((i) => i.kind)).toEqual(['login_bypass']);
  });

  it('an error sent back as 200 is a server error; stack traces and unregistered routes', async () => {
    const { plan } = await setup();
    const r = (m: string, p: string) => plan.routes.find((x) => x.method === m && x.path === p)!;
    const ctx = { hasToken: true, loginStatus: 200, notReached: 'Not reached.' };
    const del = r('DELETE', '/api/products/:id');
    const cast = JSON.stringify({
      message: 'Cast to ObjectId failed for value "codelens-invalid-id"',
      stack:
        'CastError: Cast to ObjectId failed\n    at model.Query.exec (/work/src/node_modules/mongoose/lib/query.js:4498:21)',
    });
    const res = judgeRoute(
      del,
      [
        trace(del.id, 'valid', 200),
        trace(del.id, 'no_auth', 401),
        trace(del.id, 'bad_id', 200, { body: cast }),
      ],
      ctx,
    );
    expect(res.status).toBe('fail');
    expect(res.issues.map((i) => i.kind)).toEqual(['server_error', 'stack_trace']);
    expect(res.reason).toContain('200 with an error in the body (wrong status code)');

    const list = r('GET', '/api/products');
    const gone = judgeRoute(
      list,
      [
        trace(list.id, 'valid', 404, {
          body: '<!DOCTYPE html><html><body><pre>Cannot GET /api/products</pre></body></html>',
        }),
      ],
      ctx,
    );
    expect(gone).toMatchObject({ status: 'not_executed' });
    expect(gone.reason).toContain(
      'Not registered when the app runs (Express answered "Cannot GET /api/products")',
    );
  });

  it('a refusal sent as 200 is a refusal; validation messages are not password leaks', async () => {
    const { plan } = await setup();
    const r = (m: string, p: string) => plan.routes.find((x) => x.method === m && x.path === p)!;
    const ctx = { hasToken: true, loginStatus: 200, notReached: 'Not reached.' };
    const del = r('DELETE', '/api/products/:id');
    const refused = '{"error":"You must be logged in"}';
    const res = judgeRoute(
      del,
      [trace(del.id, 'valid', 200), trace(del.id, 'no_auth', 200, { body: refused })],
      ctx,
    );
    expect(res).toMatchObject({ status: 'pass', issues: [] });
    const rejected = judgeRoute(
      del,
      [trace(del.id, 'valid', 200, { body: '{"success":false,"message":"nope"}' })],
      ctx,
    );
    expect(rejected.status).toBe('fail');
    expect(rejected.reason).toContain('(200, error in the body)');

    const reg = r('POST', '/api/users');
    const msg = judgeRoute(reg, [trace(reg.id, 'valid', 201, { leaks: ['error.password'] })], ctx);
    expect(msg.issues).toEqual([]);
  });

  it('not executed for every route when the backend never ran', async () => {
    const { manifest, read } = await setup();
    const api = await apiNotExecuted(manifest, read, 'Backend not running: no entry.');
    expect(api.routes).toHaveLength(manifest.routes.length);
    expect(new Set(api.routes.map((r) => r.status))).toEqual(new Set(['not_executed']));
    const { findings } = apiFindings(api, manifest, { traces: 't.jsonl', result: 'r.json' });
    expect(findings.map((f) => f.title)).toEqual([
      'API routes were not tested: the backend was not running',
      "Frontend calls a route the backend doesn't have: GET /api/orders",
      'Backend routes the frontend never calls (6)',
    ]);
  });
});

describe('api findings', () => {
  it('one finding per serious issue, grouped validation gaps, evidence from traces', async () => {
    const { manifest, plan } = await setup();
    const r = (m: string, p: string) => plan.routes.find((x) => x.method === m && x.path === p)!;
    const del = r('DELETE', '/api/products/:id');
    const create = r('POST', '/api/products');
    const traces = [
      trace(del.id, 'valid', 200),
      trace(del.id, 'no_auth', 200),
      trace(create.id, 'valid', 201),
      trace(create.id, 'missing_field', 201, { field: 'name' }),
    ];
    const ctx = { hasToken: true, loginStatus: 200, notReached: 'Not reached.' };
    const routes = [judgeRoute(del, traces, ctx), judgeRoute(create, traces, ctx)];
    const api: ApiResult = {
      executed: true,
      baseUrl: 'http://127.0.0.1:5000',
      tier: 1,
      auth: { register: null, login: null, tokenFrom: 'login', promoted: { isAdmin: true } },
      routes,
      traces,
      restarts: [],
      notes: [],
      summary: { routes: 2, pass: 1, fail: 1, notExecuted: 0, requests: 4, issues: {}, p50Ms: 12 },
      durationMs: 1,
    };
    const { findings, evidence } = apiFindings(api, manifest, {
      traces: 't.jsonl',
      result: 'r.json',
    });
    const titles = findings.map((f) => [f.severity, f.title]);
    expect(titles).toContainEqual([
      'high',
      'Protected route answers without a token: DELETE /api/products/:id',
    ]);
    expect(titles).toContainEqual(['low', 'No input validation (1 route)']);
    expect(titles).toContainEqual(['info', 'API tests: 1 of 2 routes passed']);
    const traceEv = evidence.filter((e) => e.kind === 'api_trace');
    expect(traceEv.map((e) => (e.kind === 'api_trace' ? e.traceIndex : -1)).sort()).toEqual([
      0, 1, 3,
    ]);
    for (const f of findings) expect(f.evidence.length).toBeGreaterThan(0);
  });
});
