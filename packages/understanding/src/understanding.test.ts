import { createAiRun, createFakeProvider } from '@codelens/ai';
import { makeEvidenceId, type ProjectManifest } from '@codelens/shared';
import { describe, expect, it } from 'vitest';
import {
  apiTable,
  apiTableMarkdown,
  architectureMermaid,
  buildArchitecture,
  buildFeatureMap,
  classifier,
  erMermaid,
  pageFeature,
  routeKey,
  singular,
  understand,
  type UnderstandingInput,
} from './index';

const route = (
  id: string,
  method: string,
  path: string,
  file: string,
  line: number,
  middleware: string[] = [],
) => ({
  id,
  method,
  path,
  middleware,
  handler: { file: 'server/controllers/productController.js', line },
  declaredAt: { file, line },
  mounted: true,
});

const manifest = {
  layout: 'client_server',
  frontend: { dir: 'client', tool: 'vite', language: 'js' },
  backend: { dir: 'server', entryFile: 'server/server.js', language: 'js', mongo: 'mongoose' },
  routes: [
    route('r1', 'GET', '/api/products', 'server/routes/products.js', 5),
    route('r2', 'DELETE', '/api/products/:id', 'server/routes/products.js', 6, [
      'protect',
      'admin',
    ]),
    route('r3', 'POST', '/api/users/login', 'server/routes/users.js', 4),
    route('r4', 'GET', '/api/orders', 'server/routes/orders.js', 3, ['protect']),
  ],
  apiCalls: [
    {
      id: 'c1',
      method: 'GET',
      path: '/api/products',
      partial: false,
      location: { file: 'client/src/actions/productActions.js', line: 3 },
      routeId: 'r1',
    },
    {
      id: 'c2',
      method: 'DELETE',
      path: '/api/products/:param',
      partial: false,
      location: { file: 'client/src/actions/productActions.js', line: 8 },
      routeId: 'r2',
    },
    {
      id: 'c3',
      method: 'POST',
      path: '/api/users/login',
      partial: false,
      location: { file: 'client/src/actions/userActions.js', line: 2 },
      routeId: 'r3',
    },
  ],
  pages: [
    {
      id: 'p1',
      path: '/',
      component: 'Home',
      componentFile: 'client/src/pages/Home.jsx',
      location: { file: 'client/src/App.jsx', line: 10 },
    },
    {
      id: 'p2',
      path: '/cart',
      component: 'Cart',
      componentFile: 'client/src/pages/Cart.jsx',
      location: { file: 'client/src/App.jsx', line: 11 },
    },
    {
      id: 'p3',
      path: '/login',
      component: 'Login',
      componentFile: 'client/src/pages/Login.jsx',
      location: { file: 'client/src/App.jsx', line: 12 },
    },
    {
      id: 'p4',
      path: '/admin/productlist',
      component: 'ProductList',
      componentFile: 'client/src/pages/ProductList.jsx',
      location: { file: 'client/src/App.jsx', line: 13 },
    },
  ],
  components: [],
  models: [
    {
      id: 'm1',
      name: 'Product',
      location: { file: 'server/models/Product.js', line: 3 },
      fields: [
        { name: 'name', type: 'String', required: true, unique: true, validators: [] },
        {
          name: 'user',
          type: 'ObjectId',
          required: true,
          unique: false,
          ref: 'User',
          validators: [],
        },
      ],
    },
    {
      id: 'm2',
      name: 'User',
      location: { file: 'server/models/User.js', line: 3 },
      fields: [{ name: 'e-mail', type: 'String', required: true, unique: true, validators: [] }],
    },
    {
      id: 'm3',
      name: 'Order',
      location: { file: 'server/models/Order.js', line: 3 },
      fields: [
        {
          name: 'user',
          type: 'ObjectId',
          required: true,
          unique: false,
          ref: 'User',
          validators: [],
        },
        {
          name: 'items',
          type: 'Array<ObjectId>',
          required: false,
          unique: false,
          ref: 'products',
          validators: [],
        },
        {
          name: 'shipping.address',
          type: 'String',
          required: false,
          unique: false,
          validators: [],
        },
      ],
    },
  ],
} as unknown as ProjectManifest;

const files: Record<string, string> = {
  'server/server.js': "const products = require('./routes/products');\n",
  'server/routes/products.js': 'a\nb\nc\nd\ne\nf\n',
  'server/routes/users.js': 'a\nb\nc\nd\n',
  'server/routes/orders.js': 'a\nb\nc\n',
  'server/controllers/productController.js': 'x\n'.repeat(20),
  'server/models/Product.js': 'x\n'.repeat(10),
  'server/models/User.js': 'x\n'.repeat(10),
  'server/models/Order.js': 'x\n'.repeat(10),
  'client/src/App.jsx': 'x\n'.repeat(20),
  'client/src/pages/Home.jsx': 'dispatch(listProducts())\n',
  'client/src/pages/Cart.jsx': '// imports the actions file but only uses addToCart\naddToCart()\n',
  'client/src/pages/Login.jsx': 'dispatch(login(email, password))\n',
  'client/src/pages/ProductList.jsx': 'listProducts(); deleteProduct(id)\n',
  'client/src/actions/productActions.js': 'x\n'.repeat(12),
  'client/src/actions/userActions.js': 'x\n'.repeat(6),
};

const input: UnderstandingInput = {
  manifest,
  importGraph: {
    'server/server.js': [
      'server/routes/products.js',
      'server/routes/users.js',
      'server/routes/orders.js',
    ],
    'server/routes/products.js': ['server/controllers/productController.js'],
    'server/controllers/productController.js': ['server/models/Product.js'],
    'client/src/App.jsx': [
      'client/src/pages/Home.jsx',
      'client/src/pages/Cart.jsx',
      'client/src/pages/Login.jsx',
    ],
    'client/src/pages/Home.jsx': ['client/src/actions/productActions.js'],
    'client/src/pages/Cart.jsx': ['client/src/actions/productActions.js'],
    'client/src/pages/Login.jsx': ['client/src/actions/userActions.js'],
    'client/src/pages/ProductList.jsx': ['client/src/actions/productActions.js'],
  },
  functions: [
    {
      file: 'client/src/actions/productActions.js',
      name: 'listProducts',
      line: 2,
      lines: 4,
      complexity: 1,
    },
    {
      file: 'client/src/actions/productActions.js',
      name: 'deleteProduct',
      line: 7,
      lines: 4,
      complexity: 1,
    },
    { file: 'client/src/actions/userActions.js', name: 'login', line: 1, lines: 4, complexity: 1 },
  ],
  lineCounts: new Map(Object.entries(files).map(([f, t]) => [f, t.split('\n').length])),
  routeModels: { r1: 'Product', r2: 'Product', r3: 'User', r4: 'Order' },
  routeRoles: { r3: 'login' },
  routeRuns: [
    { routeId: 'r1', status: 'pass', reason: '', latencyMs: 9 },
    { routeId: 'r2', status: 'fail', reason: 'malformed id → 500', latencyMs: 5 },
    { routeId: 'r3', status: 'pass', reason: '', latencyMs: 30 },
    { routeId: 'r4', status: 'not_executed', reason: 'Needs a logged-in user', latencyMs: null },
  ],
  fileText: (f) => files[f],
  evidence: [],
};

const byKey = (key: string) => buildFeatureMap(input).find((f) => f.key === key)!;

describe('naming helpers', () => {
  it('singularises resource names', () => {
    expect(['products', 'categories', 'addresses', 'news', 'status'].map(singular)).toEqual([
      'product',
      'category',
      'address',
      'new',
      'status',
    ]);
  });

  it('keys routes by resource, with auth routes together', () => {
    const r = (path: string) => routeKey({ path } as never);
    expect(r('/api/v1/products/:id')).toBe('product');
    expect(r('/api/users/login')).toBe('auth');
    expect(r('/api/auth/me')).toBe('auth');
    expect(r('/')).toBe('root');
    expect(routeKey({ path: '/api/users' } as never, 'register')).toBe('auth');
  });

  it('puts a page in its own feature unless it names an API resource', () => {
    const keys = new Set(['product', 'user', 'auth']);
    expect(pageFeature('cart', new Map([['product', 2]]), keys)).toBe('cart');
    expect(pageFeature('userlist', new Map(), keys)).toBe('user');
    expect(pageFeature('page', new Map([['product', 1]]), keys)).toBe('product');
    expect(pageFeature('home', new Map([['product', 1]]), keys)).toBe('home');
  });
});

describe('architecture', () => {
  it('sorts files into layers', () => {
    const layer = classifier(manifest);
    expect(layer('server/server.js')).toBe('entry');
    expect(layer('server/routes/products.js')).toBe('route');
    expect(layer('server/controllers/productController.js')).toBe('controller');
    expect(layer('server/models/Order.js')).toBe('model');
    expect(layer('client/src/pages/Home.jsx')).toBe('page');
    expect(layer('client/src/actions/productActions.js')).toBe('state');
    expect(layer('server/routes/products.test.js')).toBe('test');
  });

  it('counts imports between layers and states what it sees', () => {
    const a = buildArchitecture(input);
    expect(a.layerEdges).toContainEqual({ from: 'entry', to: 'route', imports: 3 });
    expect(a.layerEdges).toContainEqual({ from: 'page', to: 'state', imports: 4 });
    expect(a.keyModules[0]).toMatchObject({
      file: 'client/src/actions/productActions.js',
      importedBy: 3,
    });
    expect(a.dataFlow).toMatchObject({
      routes: 4,
      protectedRoutes: 2,
      routesWithModel: 4,
      apiCallsMatched: 3,
    });
    expect(a.observations).toContain(
      'Routes delegate to handler functions in a separate controller layer.',
    );
    expect(a.observations).toContain('There are no test files.');
  });
});

describe('feature map', () => {
  it('owns every route exactly once', () => {
    const owners = buildFeatureMap(input).flatMap((f) =>
      f.routes.filter((r) => r.owned).map((r) => r.id),
    );
    expect(owners.sort()).toEqual(['r1', 'r2', 'r3', 'r4']);
  });

  it('links pages to the routes of the functions they use', () => {
    const product = byKey('product');
    expect(product.pages.map((p) => [p.path, p.routeIds])).toEqual([
      ['/admin/productlist', ['r1', 'r2']],
    ]);
    expect(byKey('home').pages[0]!.routeIds).toEqual(['r1']);
    // Cart imports the actions file but uses none of its API functions.
    expect(byKey('cart').pages[0]!.routeIds).toEqual([]);
    expect(byKey('auth').pages.map((p) => p.path)).toEqual(['/login']);
  });

  it('links pages to RTK Query routes through the hooks they use', () => {
    const slice = 'client/src/slices/ordersApiSlice.js';
    const page = (id: string, path: string, component: string) => ({
      id,
      path,
      component,
      componentFile: `client/src/pages/${component}.jsx`,
      location: { file: 'client/src/App.jsx', line: 20 },
    });
    const text: Record<string, string> = {
      ...files,
      [slice]: 'x\n'.repeat(10),
      'client/src/pages/MyOrders.jsx': 'const { data } = useGetOrdersQuery();\n',
      'client/src/pages/Wishlist.jsx': '// imports the slice but uses none of its hooks\n',
    };
    const rtk = buildFeatureMap({
      ...input,
      manifest: {
        ...manifest,
        apiCalls: [
          ...manifest.apiCalls,
          {
            id: 'c9',
            method: 'GET',
            path: '/api/orders',
            partial: false,
            location: { file: slice, line: 4 },
            routeId: 'r4',
            callers: ['useGetOrdersQuery', 'useLazyGetOrdersQuery'],
          },
        ],
        pages: [
          ...manifest.pages,
          page('p8', '/myorders', 'MyOrders'),
          page('p9', '/wishlist', 'Wishlist'),
        ],
      },
      importGraph: {
        ...input.importGraph,
        'client/src/pages/MyOrders.jsx': [slice],
        'client/src/pages/Wishlist.jsx': [slice],
      },
      lineCounts: new Map(Object.entries(text).map(([f, t]) => [f, t.split('\n').length])),
      fileText: (f) => text[f],
    });
    const pageRoutes = Object.fromEntries(
      rtk.flatMap((f) => f.pages.map((p) => [p.path, p.routeIds])),
    );
    expect(pageRoutes['/myorders']).toEqual(['r4']);
    expect(pageRoutes['/wishlist']).toEqual([]);
  });

  it('takes status from the API tests: any failure fails the feature', () => {
    expect(byKey('product')).toMatchObject({ status: 'failed', counts: { pass: 1, fail: 1 } });
    expect(byKey('auth').status).toBe('worked');
    expect(byKey('home')).toMatchObject({ status: 'worked', routes: [{ id: 'r1', owned: false }] });
    expect(byKey('order')).toMatchObject({ status: 'not_tested', counts: { notExecuted: 1 } });
    expect(byKey('cart').status).toBe('not_tested');
  });

  it('lists models from the routes and the resource name', () => {
    expect(byKey('product').models).toEqual(['Product']);
    expect(byKey('auth').models).toEqual(['User']);
  });

  it('is "not tested" everywhere without API results', () => {
    const fs = buildFeatureMap({ ...input, routeRuns: undefined });
    expect(new Set(fs.map((f) => f.status))).toEqual(new Set(['not_tested']));
  });
});

describe('diagrams', () => {
  it('draws the layers, imports, API calls and database', () => {
    const d = architectureMermaid(buildArchitecture(input), manifest);
    expect(d).toMatch(/^flowchart LR/);
    expect(d).toContain('subgraph FE["Frontend: client (vite)"]');
    expect(d).toContain('L_entry -->|"3 imports"| L_route');
    expect(d).toContain('L_state -. "3 API calls" .-> L_route');
    expect(d).toContain('L_model --> DB');
  });

  it('draws models with safe names and their ref links', () => {
    const er = erMermaid(manifest)!;
    expect(er).toContain('  Product {');
    expect(er).toContain('    String e_mail UK "required"');
    expect(er).toContain('    String shipping_address');
    expect(er).toContain('    ObjectId user FK "required"');
    expect(er).toContain('  User ||--o{ Product : "user"');
    expect(er).toContain('  Order }o--o{ Product : "items"');
    expect(erMermaid({ ...manifest, models: [] } as ProjectManifest)).toBeNull();
  });

  it('builds the API table from owned routes only', () => {
    const rows = apiTable(buildFeatureMap(input));
    expect(rows).toHaveLength(4);
    const md = apiTableMarkdown(rows);
    expect(md).toContain('| DELETE | `/api/products/:id` | yes |');
    expect(md).toContain('failed: malformed id → 500');
  });
});

describe('understand (with AI)', () => {
  const ev = makeEvidenceId('file', 'server/routes/products.js', 5, 0);
  const withEvidence = {
    ...input,
    evidence: [
      {
        id: ev,
        kind: 'file' as const,
        stage: 'static_analysis',
        ref: { file: 'server/routes/products.js', line: 5 },
      },
    ],
  };
  const aiFor = (reply: (system: string, prompt: string) => string) => {
    const provider = createFakeProvider((r) => reply(r.system, r.prompt));
    return {
      provider,
      ai: {
        run: createAiRun({
          provider,
          models: { small: 's', large: 'l' },
          commit: 'c1',
          runInputBudget: 400_000,
          maxInputPerCall: 4500,
        }),
        maxInputPerCall: 4500,
      },
    };
  };

  it('keeps cited summary claims, rejects made-up ones, and names features by id', async () => {
    const { ai } = aiFor((system, prompt) => {
      if (system.includes('name the user-facing features')) {
        const ids = [...prompt.matchAll(/^(f_[0-9a-f]+) \|/gm)].map((m) => m[1]);
        return JSON.stringify({
          features: [
            { id: ids[0], name: 'Product catalogue', description: 'Browse products.' },
            { id: 'f_00000000000000', name: 'Ghost', description: 'Not real.' },
            { id: ids[1], name: '' },
          ],
        });
      }
      expect(prompt).toContain('# Architecture facts');
      return JSON.stringify({
        claims: [
          {
            statement: 'Products are served by server/routes/products.js.',
            evidence: [ev],
            refs: [{ file: 'server/routes/products.js', line: 5 }],
          },
          {
            statement: 'Payments live in server/routes/payments.js.',
            refs: [{ file: 'server/routes/payments.js' }],
          },
        ],
      });
    });
    const u = await understand(withEvidence, ai);
    expect(u.summary).toMatchObject({ status: 'completed', claims: [{ source: 'ai' }] });
    if (u.summary.status === 'completed')
      expect(u.summary.rejected[0]!.problems[0]!.reason).toBe('unknown_file');
    expect(u.featureNaming).toMatchObject({ status: 'completed', named: 1 });
    if (u.featureNaming.status === 'completed')
      expect(u.featureNaming.rejected.map((r) => r.reason)).toEqual([
        'unknown_feature_id',
        'bad_name',
      ]);
    expect(u.features[0]).toMatchObject({ name: 'Product catalogue', nameSource: 'ai' });
    expect(u.api.rows.find((r) => r.path === '/api/products')!.feature).toBe('Product catalogue');
  });

  it('keeps every computed part when the AI is off or fails', async () => {
    const off = await understand(input, { off: 'No AI provider configured' });
    expect(off.summary).toEqual({ status: 'skipped', reason: 'No AI provider configured' });
    expect(off.features.length).toBeGreaterThan(0);
    expect(off.diagrams.er).toContain('erDiagram');

    const { ai } = aiFor(() => {
      throw new Error('Groq 503: unavailable');
    });
    const failed = await understand(input, ai);
    expect(failed.summary).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining('503'),
    });
    expect(failed.featureNaming.status).toBe('failed');
    expect(failed.features.every((f) => f.nameSource === 'derived')).toBe(true);
  });
});
