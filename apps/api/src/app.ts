import { MANIFEST_SCHEMA_VERSION, STAGES } from '@codelens/shared';
import express from 'express';
import { pinoHttp } from 'pino-http';
import { errorHandler } from './errors';
import { evaluationsRouter, type EvaluationRouteDeps } from './routes/evaluations';

export type AppDeps = EvaluationRouteDeps;

export function createApp(deps: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    pinoHttp({
      logger: deps.logger,
      autoLogging: { ignore: (req) => req.url === '/health' },
    }),
  );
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

  app.use('/evaluations', evaluationsRouter(deps));

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found', message: 'Route not found' });
  });
  app.use(errorHandler(deps.logger));
  return app;
}
