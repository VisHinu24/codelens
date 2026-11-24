/**
 * Phase 15 fixes: secret link tokens never reach request logs, and audit entries outlive the
 * evaluation they are about.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  redactUrl,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { signedIn } from './session';
import { afterAll, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const orgId = env.DEFAULT_ORG_ID;
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({
  redisUrl: env.REDIS_URL,
  prefix: `test-${randomUUID().slice(0, 8)}`,
  attempts: 1,
});

const lines: string[] = [];
const destination = new Writable({
  write(chunk, _enc, done) {
    lines.push(String(chunk));
    done();
  },
});
const logger = createLogger('test', { level: 'info', destination });
const app = createApp({ prisma, queue, storage, logger, orgId });
const api = await signedIn(app);

afterAll(async () => {
  await queue.close();
  storage.destroy();
});

describe('request logs', () => {
  it('redacts the token in viva and share link paths', () => {
    expect(redactUrl('/viva/abc123/start')).toBe('/viva/[redacted]/start');
    expect(redactUrl('/shared/abc123?x=1')).toBe('/shared/[redacted]?x=1');
    expect(redactUrl('/api/viva/abc123')).toBe('/api/viva/[redacted]');
    expect(redactUrl('/evaluations/abc123')).toBe('/evaluations/abc123');
  });

  it('never writes a link token into the log', async () => {
    const token = randomBytes(24).toString('base64url');
    await api.get(`/shared/${token}`);
    await api.get(`/viva/${token}`);
    await api.post(`/viva/${token}/start`);
    const log = lines.join('');
    expect(log).toContain('/shared/[redacted]');
    expect(log).toContain('/viva/[redacted]');
    expect(log).not.toContain(token);
  });
});

describe('audit entries', () => {
  it('stay when their evaluation is deleted', async () => {
    const submission = await prisma.submission.create({
      data: {
        orgId,
        submitterName: 'Audit Student',
        source: 'url',
        repoUrl: 'https://github.com/a/b',
      },
    });
    const evaluation = await prisma.evaluation.create({ data: { submissionId: submission.id } });
    const entry = await prisma.auditLog.create({
      data: {
        orgId,
        evaluationId: evaluation.id,
        action: 'score.override',
        subject: { evaluationId: evaluation.id, submitterName: 'Audit Student' },
      },
    });
    await prisma.submission.delete({ where: { id: submission.id } });
    const kept = await prisma.auditLog.findUniqueOrThrow({ where: { id: entry.id } });
    expect(kept.evaluationId).toBeNull();
    expect(kept.subject).toMatchObject({ evaluationId: evaluation.id });
    await prisma.auditLog.delete({ where: { id: entry.id } });
  });
});
