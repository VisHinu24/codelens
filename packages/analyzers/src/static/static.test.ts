import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { detectProject } from '../detect';
import { loadTree, memoryTree } from '../tree';
import { parseCode } from './ast';
import { inferEnvType } from './env';
import { findClones, normalisedTokens } from './metrics';
import { analyzeProject, joinPaths, matchRoute, maskSecret, urlPattern } from './index';

const files: Record<string, string> = {
  'README.md': '# Shop\n\n## Setup\n\nnpm install\nnpm start\n\nSet JWT_SECRET in .env\n',
  'server/package.json': JSON.stringify({
    dependencies: { express: '^4', mongoose: '^8', cors: '^2', jsonwebtoken: '^9' },
    scripts: { start: 'node index.js' },
  }),
  'server/.env.example': 'MONGO_URI=\n',
  'server/.env': 'MONGO_URI=mongodb+srv://shop:realpass123@cluster0.x.net/db\nJWT_SECRET=abc\n',
  'server/index.js': `
const express = require('express');
const cors = require('cors');
const userRoutes = require('./routes/users');
const { protect } = require('./middleware/auth');
const app = express();
app.use(cors());
app.use(express.json());
app.use('/api/users', userRoutes);
app.use('/api/posts', protect, require('./routes/posts'));
require('./routes/legacy')(app);
app.listen(process.env.PORT || 5000);
`,
  'server/routes/users.js': `
const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/userController');
const { protect, admin } = require('../middleware/auth');
router.post('/register', ctrl.register);
router.post('/login', ctrl.login);
router.get('/:id', protect, ctrl.getUser);
router.put('/:id/avatar', ctrl.uploadAvatar);
router.route('/').get(ctrl.getUsers).post(protect, admin, ctrl.createUser);
module.exports = router;
`,
  'server/routes/posts.js': `
import { Router } from 'express';
import logger from '../middleware/logger';
const r = Router();
r.use(logger);
r.get('/', (req, res) => res.json([]));
r.delete('/:id', async (req, res) => {});
export default r;
`,
  'server/routes/legacy.js': `module.exports = (app) => { app.get('/api/health', (req, res) => res.send('ok')); };`,
  'server/middleware/auth.js': `exports.protect = (req, res, next) => next();\nexports.admin = (req, res, next) => next();`,
  'server/middleware/logger.js': `export default function logger(req, res, next) { next(); }`,
  'server/controllers/userController.js': `
const User = require('../models/User');
const jwt = require('jsonwebtoken');
const { JWT_SECRET, PORT = 5000 } = process.env;
exports.register = async (req, res) => {
  const existing = await User.findOne({ email: req.body.email });
  const token = jwt.sign({ id: 1 }, 'supersecretvalue123');
  res.json({ token });
};
exports.login = async (req, res) => {};
exports.getUser = async (req, res) => { if (process.env.DEBUG === 'true') console.log(1); };
exports.getUsers = async (req, res) => {};
exports.createUser = async (req, res) => {};
exports.uploadAvatar = async (req, res) => {};
`,
  'server/models/User.js': `
const mongoose = require('mongoose');
const userSchema = new mongoose.Schema({
  name: { type: String, required: true },
  email: { type: String, unique: true, required: [true, 'Email is required'], match: /@/ },
  posts: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Post' }],
  address: { city: String, zip: Number },
}, { timestamps: true });
module.exports = mongoose.model('User', userSchema);
`,
  'client/package.json': JSON.stringify({
    dependencies: { react: '^18', 'react-router-dom': '^6', axios: '^1', vite: '^5' },
  }),
  'client/src/App.jsx': `
import { Routes, Route } from 'react-router-dom';
import Home from './pages/Home';
import Users from './pages/Users';
import UserDetail from './pages/UserDetail';
export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="users" element={<Protected><Users /></Protected>}>
        <Route path=":id" element={<UserDetail />} />
      </Route>
    </Routes>
  );
}
function Protected({ children }) { return <>{children}</>; }
`,
  'client/src/api.js': `import axios from 'axios';\nconst API = axios.create({ baseURL: import.meta.env.VITE_API_URL });\nexport default API;`,
  'client/src/pages/Home.jsx': `export default function Home() { return <h1>Home</h1>; }`,
  'client/src/pages/UserDetail.jsx': `export default function UserDetail() { return <p/>; }`,
  'client/src/pages/Users.jsx': `
import API from '../api';
const BASE = import.meta.env.VITE_BASE;
export default function Users({ id }) {
  API.get('/api/users/' + id);
  fetch('/api/posts', { method: 'POST' });
  fetch(\`\${BASE}/api/missing\`);
  return <div />;
}
`,
};

const source = { type: 'zip' as const };

async function analyse(extra: Record<string, string> = {}) {
  const tree = memoryTree({ ...files, ...extra });
  const manifest = await detectProject(tree, { source });
  return analyzeProject(tree, manifest, {
    projectDir: '/nonexistent',
    eslint: false,
    audit: false,
  });
}

describe('analyzeProject on a MERN fixture', async () => {
  const res = await analyse();
  const m = res.manifest;
  const route = (method: string, path: string) =>
    m.routes.find((r) => r.method === method && r.path === path);

  it('extracts mounted routes with full paths and middleware chains', () => {
    expect(m.routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      [
        'DELETE /api/posts/:id',
        'GET /api/health',
        'GET /api/posts',
        'GET /api/users',
        'GET /api/users/:id',
        'POST /api/users',
        'POST /api/users/login',
        'POST /api/users/register',
        'PUT /api/users/:id/avatar',
      ].sort(),
    );
    // App-wide middleware runs first, exactly as Express would run it.
    expect(route('GET', '/api/users/:id')?.middleware).toEqual(['cors', 'express.json', 'protect']);
    expect(route('POST', '/api/users')?.middleware).toEqual([
      'cors',
      'express.json',
      'protect',
      'admin',
    ]);
    expect(route('DELETE', '/api/posts/:id')?.middleware).toEqual([
      'cors',
      'express.json',
      'protect',
      'logger',
    ]);
    expect(m.routes.every((r) => r.mounted)).toBe(true);
  });

  it('resolves handlers to their definitions across files', () => {
    expect(route('POST', '/api/users/register')?.handler).toEqual({
      file: 'server/controllers/userController.js',
      line: 5,
    });
    expect(route('POST', '/api/users/register')?.declaredAt).toEqual({
      file: 'server/routes/users.js',
      line: 6,
    });
    expect(route('GET', '/api/health')?.handler.file).toBe('server/routes/legacy.js');
  });

  it('extracts Mongoose models with types, validators and refs', () => {
    expect(m.models).toHaveLength(1);
    const fields = Object.fromEntries(m.models[0]!.fields.map((f) => [f.name, f]));
    expect(m.models[0]!.name).toBe('User');
    expect(fields.name).toMatchObject({ type: 'String', required: true });
    expect(fields.email).toMatchObject({ required: true, unique: true, validators: ['match'] });
    expect(fields.posts).toMatchObject({ type: 'Array<ObjectId>', ref: 'Post' });
    expect(fields['address.city']?.type).toBe('String');
    expect(fields.createdAt?.type).toBe('Date');
  });

  it('extracts React Router pages, including nested routes and wrappers', () => {
    expect(m.pages.map((p) => [p.path, p.component, p.componentFile])).toEqual([
      ['/', 'Home', 'client/src/pages/Home.jsx'],
      ['/users', 'Users', 'client/src/pages/Users.jsx'],
      ['/users/:id', 'UserDetail', 'client/src/pages/UserDetail.jsx'],
    ]);
    expect(m.components.map((c) => c.name)).toEqual(
      expect.arrayContaining(['App', 'Home', 'Users', 'Protected']),
    );
  });

  it('maps frontend calls to backend routes', () => {
    const calls = Object.fromEntries(m.apiCalls.map((c) => [`${c.method} ${c.path}`, c]));
    expect(calls['GET /api/users/:param']?.routeId).toBe(route('GET', '/api/users/:id')?.id);
    expect(calls['POST /api/posts']?.routeId).toBeNull(); // no such backend route
    expect(calls['GET /api/missing']).toMatchObject({ partial: true, routeId: null });
  });

  it('maps RTK Query endpoints to routes, with the hooks pages call them through', async () => {
    const rtk = await analyse({
      'client/src/constants.js': `export const BASE_URL = '';\nexport const USERS_URL = '/api/users';`,
      'client/src/slices/apiSlice.js': `
import { fetchBaseQuery, createApi } from '@reduxjs/toolkit/query/react';
import { BASE_URL } from '../constants';
export const apiSlice = createApi({ baseQuery: fetchBaseQuery({ baseUrl: BASE_URL }), endpoints: () => ({}) });
`,
      'client/src/slices/usersApiSlice.js': `
import { apiSlice } from './apiSlice';
import { USERS_URL } from '../constants';
export const usersApiSlice = apiSlice.injectEndpoints({
  endpoints: (builder) => ({
    login: builder.mutation({ query: (data) => ({ url: \`\${USERS_URL}/login\`, method: 'POST', body: data }) }),
    getUsers: builder.query({ query: () => ({ url: USERS_URL }) }),
    getUser: builder.query({ query(id) { return \`\${USERS_URL}/\${id}\`; } }),
    uploadAvatar: builder.mutation({ query: ({ id, form }) => ({ url: USERS_URL + '/' + id + '/avatar', method: 'PUT', body: form }) }),
  }),
});
export const { useLoginMutation, useGetUsersQuery } = usersApiSlice;
`,
    });
    const calls = rtk.manifest.apiCalls.filter((c) => c.callers);
    const byHook = Object.fromEntries(calls.map((c) => [c.callers![0], c]));
    const routeId = (method: string, path: string) =>
      rtk.manifest.routes.find((r) => r.method === method && r.path === path)?.id;
    expect(byHook.useLoginMutation).toMatchObject({
      method: 'POST',
      path: '/api/users/login',
      partial: false,
      routeId: routeId('POST', '/api/users/login'),
    });
    expect(byHook.useGetUsersQuery).toMatchObject({
      method: 'GET',
      routeId: routeId('GET', '/api/users'),
      callers: ['useGetUsersQuery', 'useLazyGetUsersQuery'],
    });
    expect(byHook.useGetUserQuery?.routeId).toBe(routeId('GET', '/api/users/:id'));
    expect(byHook.useUploadAvatarMutation?.routeId).toBe(routeId('PUT', '/api/users/:id/avatar'));
  });

  it('discovers env vars with types, scope and documentation', () => {
    const env = Object.fromEntries(m.envVars.map((e) => [e.key, e]));
    expect(env.MONGO_URI).toMatchObject({ inferredType: 'mongo_uri', documented: true });
    expect(env.JWT_SECRET).toMatchObject({
      inferredType: 'secret',
      documented: true,
      scope: 'backend',
    });
    expect(env.PORT).toMatchObject({ inferredType: 'port', documented: false });
    expect(env.DEBUG?.inferredType).toBe('boolean');
    expect(env.VITE_API_URL).toMatchObject({ inferredType: 'url', scope: 'frontend' });
  });

  it('raises security findings with redacted evidence', () => {
    const rules = res.findings.map((f) => f.title);
    expect(rules).toContain('Committed .env file');
    expect(rules).toContain('Hard-coded JWT secret');
    expect(rules).toContain('CORS allows any origin');
    expect(rules).toContain('Query built from raw request data');
    expect(rules).toContain('PUT /api/users/:id/avatar has no auth middleware');
    expect(rules.some((t) => t.includes('/register'))).toBe(false); // public route
    const all = JSON.stringify([res.findings, res.evidence]);
    expect(all).not.toContain('realpass123');
    expect(all).not.toContain('supersecretvalue123');
  });

  it('cites existing evidence for every finding', () => {
    const ids = new Set(res.evidence.map((e) => e.id));
    for (const f of res.findings) {
      expect(f.evidence.length).toBeGreaterThan(0);
      for (const e of f.evidence) expect(ids.has(e)).toBe(true);
    }
  });

  it('reports engineering signals and an import graph', () => {
    expect(res.report.readme).toMatchObject({
      hasInstallSteps: true,
      hasRunSteps: true,
      hasEnvExample: true,
    });
    expect(res.report.readme.undocumentedEnv).toContain('PORT');
    expect(res.findings.some((f) => f.title === 'No automated tests')).toBe(true);
    expect(res.importGraph['server/index.js']).toEqual(
      expect.arrayContaining([
        'server/routes/users.js',
        'server/routes/posts.js',
        'server/middleware/auth.js',
      ]),
    );
    expect(res.report.files.parseErrors).toEqual([]);
  });
});

describe('helpers', () => {
  it('joinPaths', () => {
    expect(joinPaths('/api/', '/users/')).toBe('/api/users');
    expect(joinPaths('', '/')).toBe('/');
    expect(joinPaths('/a', ':id?')).toBe('/a/:id?');
  });

  it('urlPattern drops unknown bases, origins and query strings', () => {
    const p = (code: string) => {
      const res = parseCode('x.js', `(${code})`);
      if ('error' in res) throw new Error(res.error);
      const expr = (res.ast.program.body[0] as unknown as { expression: never }).expression;
      return urlPattern(expr, new Map());
    };
    expect(p('`http://localhost:5000/api/users/${id}?x=1`')).toEqual({
      path: '/api/users/:param',
      partial: false,
    });
    expect(p('`${API}/products`')).toEqual({ path: '/products', partial: true });
    expect(p("'/api/a/' + id + '/b'")).toEqual({ path: '/api/a/:param/b', partial: false });
    expect(p("'hello world'")).toBeNull();
  });

  it('matchRoute prefers exact, then suffix matches for unknown bases', () => {
    const r = (method: string, path: string) =>
      ({
        id: path,
        method,
        path,
        middleware: [],
        handler: { file: 'a' },
        declaredAt: { file: 'a' },
        mounted: true,
      }) as never;
    const routes = [
      r('GET', '/api/products'),
      r('GET', '/api/products/:id'),
      r('POST', '/api/products'),
    ];
    expect(matchRoute('GET', '/api/products/:param', false, routes)?.path).toBe(
      '/api/products/:id',
    );
    expect(matchRoute('GET', '/products', true, routes)?.path).toBe('/api/products');
    expect(matchRoute('DELETE', '/api/products', false, routes)).toBeNull();
  });

  it('inferEnvType and maskSecret', () => {
    expect(inferEnvType('MONGODB_URI')).toBe('mongo_uri');
    expect(inferEnvType('STRIPE_SECRET_KEY')).toBe('secret');
    expect(inferEnvType('CLIENT_URL')).toBe('url');
    expect(inferEnvType('BCRYPT_ROUNDS')).toBe('number');
    expect(maskSecret('sk_live_abcdefghijklmnop')).toBe('sk_l…(24 chars)');
  });

  it('finds copy-pasted code even when names differ', () => {
    const body = (v: string) =>
      Array.from(
        { length: 12 },
        (_, i) => `const ${v}${i} = items.filter((x) => x.id === ${i}).map((x) => x.name);`,
      ).join('\n');
    const vocab = new Map<string, number>();
    const tok = (code: string) => {
      const res = parseCode('a.js', code);
      if ('error' in res) throw new Error(res.error);
      return normalisedTokens(res.ast, vocab);
    };
    const { clones, percentage } = findClones([
      { file: 'a.js', tokens: tok(body('a')) },
      { file: 'b.js', tokens: tok(body('zz')) },
    ]);
    expect(clones[0]).toMatchObject({ a: { file: 'a.js' }, b: { file: 'b.js' } });
    expect(percentage).toBeGreaterThan(0.4);
  });
});

describe('ESLint with the CodeLens ruleset', () => {
  const dirs: string[] = [];
  afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

  it('lints real files and ignores the project ESLint config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codelens-eslint-'));
    dirs.push(dir);
    const write = async (p: string, c: string) => {
      await mkdir(dirname(join(dir, p)), { recursive: true });
      await writeFile(join(dir, p), c);
    };
    await write('server/package.json', JSON.stringify({ dependencies: { express: '4' } }));
    await write('client/package.json', JSON.stringify({ dependencies: { react: '18' } }));
    await write('server/index.js', 'var x = 1;\nif (x == "1") { undefinedFn(); }\n');
    await write(
      'client/src/App.tsx',
      'export const App = () => { let a = 1; return <div>{a}</div>; };\n',
    );
    // A malicious config must never be loaded.
    await write('eslint.config.js', "throw new Error('project config was executed');\n");
    const tree = await loadTree(dir);
    const manifest = await detectProject(tree, { source });
    const res = await analyzeProject(tree, manifest, { projectDir: dir, audit: false });
    const ruleIds = res.eslint!.rules.map((r) => r.ruleId);
    expect(ruleIds).toEqual(
      expect.arrayContaining(['no-undef', 'eqeqeq', 'no-var', 'prefer-const']),
    );
    expect(res.report.audit.status).toBe('skipped');
  }, 60_000);
});

describe('route extraction edge cases', () => {
  const routesOf = async (extra: Record<string, string>) => {
    const tree = memoryTree({
      'client/package.json': JSON.stringify({ dependencies: { react: '18' } }),
      'server/package.json': JSON.stringify({ dependencies: { express: '4', mongoose: '8' } }),
      ...extra,
    });
    const manifest = await detectProject(tree, { source });
    const res = await analyzeProject(tree, manifest, {
      projectDir: '/none',
      eslint: false,
      audit: false,
    });
    return res.manifest.routes
      .map((r) => `${r.method} ${r.path}${r.mounted ? '' : ' (unmounted)'}`)
      .sort();
  };

  it('follows an app created in one file and used in another (socket.io setups)', async () => {
    expect(
      await routesOf({
        'server/socket.js':
          "const express = require('express');\nconst app = express();\nmodule.exports = { app };",
        'server/index.js':
          "const { app } = require('./socket');\nconst items = require('./routes/items');\napp.use('/api/items', items);\napp.get('*', (req, res) => res.send('ok'));",
        'server/routes/items.js':
          "const router = require('express').Router();\nrouter.get('/:id', (req, res) => {});\nmodule.exports = router;",
      }),
    ).toEqual(['GET /*', 'GET /api/items/:id']);
  });

  it('treats an Express file that also renders React (SSR) as server code', async () => {
    const tree = memoryTree({
      'package.json': JSON.stringify({
        dependencies: { express: '4', react: '18', 'react-dom': '18', mongoose: '8' },
      }),
      'server/express.js':
        "import express from 'express';\nimport { renderToString } from 'react-dom/server';\nconst app = express();\napp.get('/api/ping', (req, res) => res.send('pong'));\napp.get('*', (req, res) => res.send(renderToString(<div />)));\nexport default app;",
    });
    const manifest = await detectProject(tree, { source });
    const res = await analyzeProject(tree, manifest, {
      projectDir: '/none',
      eslint: false,
      audit: false,
    });
    expect(res.manifest.routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /*',
      'GET /api/ping',
    ]);
  });

  it('does not mistake (req, res, next) middleware for a route function', async () => {
    expect(
      await routesOf({
        'server/index.js':
          "const express = require('express');\nconst auth = require('./auth');\nconst app = express();\napp.use(auth);\napp.post('/api/x', (req, res) => {});",
        'server/auth.js': 'module.exports = (req, res, next) => { req.get("x"); next(); };',
      }),
    ).toEqual(['POST /api/x']);
  });
});
