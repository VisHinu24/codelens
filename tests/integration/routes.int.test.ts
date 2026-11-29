/**
 * Phase 15 exit gate 1: no open routes. Walks every route Express has registered and proves
 * each one declares a policy and refuses a request without a session, except the public list.
 * Also checks roles and cross-site requests.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { POLICY_MARK, PUBLIC_MARK } from '@codelens/api/auth/policy';
import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { signedIn, userIn } from './session';

const env = parseEnv(ServerEnvSchema, process.env);
const orgId = env.DEFAULT_ORG_ID;
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({
  redisUrl: env.REDIS_URL,
  prefix: `test-${randomUUID().slice(0, 8)}`,
  attempts: 1,
});
const app = createApp({
  prisma,
  queue,
  storage,
  logger: createLogger('test', { level: 'silent' }),
  orgId,
  // Mounted so its routes are walked too.
  remote: { token: 'x', repo: 'a/b', workflow: 'w.yml', ref: 'main' },
});

afterAll(async () => {
  await queue.close();
  storage.destroy();
});

type Layer = {
  route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> };
  handle: { stack?: Layer[] } & Record<symbol, unknown>;
};

/** Every route: where it lives, its methods, and whether its router is public. */
function routes() {
  const out: Array<{ path: string; methods: string[]; public: boolean; policy: string | null }> =
    [];
  const walk = (layers: Layer[], isPublic: boolean) => {
    for (const layer of layers) {
      if (layer.route) {
        const marks = layer.route.stack.map(
          (h) => (h.handle as Record<symbol, unknown>)[POLICY_MARK] as string | undefined,
        );
        out.push({
          path: layer.route.path,
          methods: Object.keys(layer.route.methods),
          public: isPublic,
          policy: marks.find(Boolean) ?? null,
        });
      } else if (layer.handle.stack) {
        walk(layer.handle.stack, isPublic || layer.handle[PUBLIC_MARK] === true);
      }
    }
  };
  walk((app as unknown as { router: { stack: Layer[] } }).router.stack, false);
  return out;
}

const PUBLIC_APP_ROUTES = ['/health'];
const PREFIXES = [
  '',
  '/evaluations',
  '/cohorts',
  '/webhooks',
  '/org',
  '/me',
  '/dev/remote-evaluations',
];
const fill = (path: string) =>
  path.replace(/:(\w+)/g, (_m, name: string) =>
    name === 'category' ? 'security' : name === 'index' ? '0' : 'cm0000000000000000000000aa',
  );

describe('route inventory', () => {
  it('gives every non-public route a policy', () => {
    const all = routes();
    expect(all.length).toBeGreaterThan(45);
    const missing = all.filter(
      (r) => !r.public && !r.policy && !PUBLIC_APP_ROUTES.includes(r.path),
    );
    expect(missing).toEqual([]);
  });

  it('refuses every protected route without a session', async () => {
    const checked: string[] = [];
    for (const r of routes().filter((x) => x.policy)) {
      for (const method of r.methods) {
        let reached = false;
        for (const prefix of PREFIXES) {
          const res = await (
            request(app) as unknown as Record<string, (u: string) => request.Test>
          )[method]!(`${prefix}${fill(r.path)}`);
          if (res.status === 404 && res.body.message === 'Route not found') continue;
          // Nothing protected may answer without a session.
          expect(res.status, `${method.toUpperCase()} ${prefix}${r.path}`).toBe(401);
          reached = true;
        }
        expect(reached, `${method.toUpperCase()} ${r.path} not found under any prefix`).toBe(true);
        checked.push(`${method} ${r.path}`);
      }
    }
    expect(checked.length).toBeGreaterThan(35);
  });
});

describe('roles', () => {
  it('lets each role do exactly what the policy table allows', async () => {
    const admin = await signedIn(app);
    const evaluator = await signedIn(app, await userIn(orgId, 'evaluator', 'eval-roles@test.dev'));
    const student = await signedIn(app, await userIn(orgId, 'student', 'student-roles@test.dev'));

    await admin.get('/webhooks').expect(200);
    await evaluator.get('/webhooks').expect(403);
    await student.get('/webhooks').expect(403);

    await admin.get('/evaluations').expect(200);
    await evaluator.get('/evaluations').expect(200);
    await student.get('/evaluations').expect(403);
    await student.get('/cohorts').expect(403);
  });

  it('refuses a state change started by another site', async () => {
    const admin = await signedIn(app);
    const res = await admin
      .post('/cohorts')
      .set('Origin', 'https://evil.example')
      .send({ name: 'Cross-site' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('cross_site');
    await admin
      .post('/cohorts')
      .set('Sec-Fetch-Site', 'cross-site')
      .send({ name: 'Cross-site' })
      .expect(403);
  });
});

describe('public routes', () => {
  it('answers health, sign-in, shared and viva links without a session', async () => {
    await request(app).get('/health').expect(200);
    await request(app).get('/auth/options').expect(200);
    // Unknown tokens: a 404 from the route itself, not a 401.
    const token = randomBytes(32).toString('base64url');
    expect((await request(app).get(`/shared/${token}`)).status).toBe(404);
    expect((await request(app).get(`/viva/${token}`)).status).toBe(404);
  });
});
