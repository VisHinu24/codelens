import { prisma } from '@codelens/db';
import { MANIFEST_SCHEMA_VERSION, parseEnv, ServerEnvSchema, STAGES } from '@codelens/shared';
import express from 'express';
import { z } from 'zod';

const env = parseEnv(
  ServerEnvSchema.extend({ API_PORT: z.coerce.number().int().default(4000) }),
  process.env,
);

const app = express();
app.use(express.json({ limit: '1mb' }));

app.get('/health', async (_req, res) => {
  let database: 'ok' | 'down' = 'ok';
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    database = 'down';
  }
  res.status(database === 'ok' ? 200 : 503).json({
    service: 'api',
    database,
    manifestSchemaVersion: MANIFEST_SCHEMA_VERSION,
    stages: STAGES,
  });
});

// Submission endpoints (POST /evaluations, GET /evaluations/:id) arrive in Phase 1.

app.listen(env.API_PORT, () => {
  console.log(`CodeLens API listening on http://localhost:${env.API_PORT}`);
});
