import { redactedRequest, type ReportsQueue } from '@codelens/server';
import { MANIFEST_SCHEMA_VERSION, STAGES } from '@codelens/shared';
import express from 'express';
import { pinoHttp } from 'pino-http';
import { devAuthConfig, type AuthConfig } from './auth/config';
import { loadSession } from './auth/context';
import { policy, publicRouter, sameOrigin } from './auth/policy';
import { authRouter } from './auth/routes';
import { errorHandler } from './errors';
import { rateLimit } from './rate-limit';
import { evaluationsRouter, type EvaluationRouteDeps } from './routes/evaluations';
import { cohortsRouter } from './routes/cohorts';
import { reportsRouter, sharedRouter } from './routes/reports';
import { scoresRouter } from './routes/scores';
import { vivaRouters, type VivaRouteDeps } from './routes/viva';
import { remoteRouter, type RemoteConfig } from './routes/remote';
import { webhooksRouter } from './routes/webhooks';
import { meRouter } from './routes/me';
import { orgRouter } from './routes/org';

export type AppDeps = EvaluationRouteDeps &
  Pick<VivaRouteDeps, 'vivaQueue'> & {
    /** PDFs, cohort re-scores and webhooks; those routes answer 503 without it. */
    reportsQueue?: ReportsQueue;
    /** Development only: evaluate on GitHub Actions and import the result. Off when unset. */
    remote?: RemoteConfig;
    /** Sign-in settings; development defaults (dev login, no Google) when unset. */
    auth?: AuthConfig;
    /** Caps requests that start work (new evaluations, re-runs) per client IP; off when unset. */
    writeLimitPerMinute?: number;
  };

export function createApp(deps: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    pinoHttp({
      logger: deps.logger,
      autoLogging: { ignore: (req) => req.url === '/health' },
      // Viva and share links carry their secret in the path.
      serializers: { req: redactedRequest },
    }),
  );
  const auth = deps.auth ?? devAuthConfig();
  app.use(loadSession(deps.prisma));
  app.use(sameOrigin(auth.appOrigin));
  // A class list of 500 rows is larger than any other request body.
  app.post('/cohorts/:id/submissions', policy('cohort.manage'), express.json({ limit: '512kb' }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', async (_req, res) => {
    const [database, queue] = await Promise.all([
      deps.prisma.$queryRaw`SELECT 1`.then(
        () => 'ok' as const,
        () => 'down' as const,
      ),
      // Any Redis round-trip proves the queue is reachable.
      deps.queue.getActiveCount().then(
        () => 'ok' as const,
        () => 'down' as const,
      ),
    ]);
    const ok = database === 'ok' && queue === 'ok';
    res.status(ok ? 200 : 503).json({
      service: 'api',
      database,
      queue,
      manifestSchemaVersion: MANIFEST_SCHEMA_VERSION,
      stages: STAGES,
    });
  });

  if (deps.writeLimitPerMinute) {
    const limit = rateLimit({ max: deps.writeLimitPerMinute, windowMs: 60_000 });
    // Only requests that queue sandbox work; reads, viva and score edits stay unlimited.
    app.use('/evaluations', (req, res, next) =>
      req.method === 'GET' || /\/(viva|score)(\/|$)/.test(req.path)
        ? next()
        : limit(req, res, next),
    );
    // Student viva pages save answers every few seconds; this only stops floods.
    app.use('/viva', rateLimit({ max: 120, windowMs: 60_000 }));
    app.use(['/cohorts', '/webhooks', '/dev'], (req, res, next) =>
      req.method === 'GET' ? next() : limit(req, res, next),
    );
    // Links are guessable only by brute force; this makes that pointless.
    app.use('/shared', rateLimit({ max: 60, windowMs: 60_000 }));
  }
  // Public: sign-in itself, and links that carry their own secret token.
  app.use('/auth', publicRouter(authRouter({ ...deps, auth })));
  const viva = vivaRouters(deps);
  app.use('/viva', publicRouter(viva.student));
  app.use('/shared', publicRouter(sharedRouter(deps)));
  // Everything else declares a policy on each route (checked by tests/integration/routes).
  app.use('/evaluations', evaluationsRouter(deps));
  app.use('/evaluations', viva.evaluator);
  app.use('/evaluations', scoresRouter(deps));
  app.use('/evaluations', reportsRouter(deps));
  app.use('/cohorts', cohortsRouter(deps));
  app.use('/webhooks', webhooksRouter(deps));
  app.use('/org', orgRouter(deps));
  app.use('/me', meRouter(deps));
  if (deps.remote)
    app.use('/dev/remote-evaluations', remoteRouter({ ...deps, remote: deps.remote }));

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found', message: 'Route not found' });
  });
  app.use(errorHandler(deps.logger));
  return app;
}
