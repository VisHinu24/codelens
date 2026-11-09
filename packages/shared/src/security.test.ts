import { describe, expect, it } from 'vitest';
import { ServerEnvSchema } from './env';
import { EvaluationJobSchema } from './queue';

const env = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET: 'b',
  S3_ACCESS_KEY_ID: 'k',
  S3_SECRET_ACCESS_KEY: 's',
};

describe('EvaluationJobSchema', () => {
  it('accepts a cuid and a plain org id', () => {
    expect(
      EvaluationJobSchema.safeParse({
        evaluationId: 'cmabc123def456ghi789jk',
        orgId: 'org_default',
      }).success,
    ).toBe(true);
  });

  it('rejects ids that could escape the work folder or storage prefix', () => {
    for (const evaluationId of ['../..', '../../etc', 'ABC/def', '']) {
      expect(EvaluationJobSchema.safeParse({ evaluationId, orgId: 'org_default' }).success).toBe(
        false,
      );
    }
    expect(
      EvaluationJobSchema.safeParse({ evaluationId: 'cmabc123def456ghi789jk', orgId: '../x' })
        .success,
    ).toBe(false);
  });
});

describe('ENV_ENCRYPTION_KEY', () => {
  it('treats an empty value as not set', () => {
    const parsed = ServerEnvSchema.parse({ ...env, ENV_ENCRYPTION_KEY: '' });
    expect(parsed.ENV_ENCRYPTION_KEY).toBeUndefined();
  });

  it('refuses the key that was published in .env.example', () => {
    const res = ServerEnvSchema.safeParse({
      ...env,
      ENV_ENCRYPTION_KEY: 'z6x+8kbf7PMA1zbBFO5t12ovJRqwQshbLLL3eIZLemA=',
    });
    expect(res.success).toBe(false);
  });

  it('accepts a fresh 32-byte key', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    expect(ServerEnvSchema.parse({ ...env, ENV_ENCRYPTION_KEY: key }).ENV_ENCRYPTION_KEY).toBe(key);
  });
});
