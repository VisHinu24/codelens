/**
 * Phase 15 exit gate 5, keys: every v1 secret in the database opens after it is re-wrapped as
 * v2, and running the re-wrap again changes nothing.
 *
 *   npm run infra:up && npm run test:integration
 */
import { rewrapSecrets } from '@codelens/api/secrets-rewrap';
import { prisma } from '@codelens/db';
import { createSecretBox, localKeyProvider } from '@codelens/server';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

const run = randomUUID().slice(0, 8);
const orgId = `org_keys_${run}`;
const KEY = randomBytes(32).toString('base64');

function sealV1(v: object) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(KEY, 'base64'), iv);
  const body = Buffer.concat([c.update(JSON.stringify(v), 'utf8'), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')}`;
}

afterAll(async () => {
  await prisma.organization.delete({ where: { id: orgId } });
});

describe('re-wrapping v1 secrets', () => {
  it('turns every v1 value into v2 that opens to the same values', async () => {
    await prisma.organization.create({ data: { id: orgId, name: 'Keys org' } });
    const env = { MONGO_URI: `mongodb://x/${run}`, JWT_SECRET: 'shh' };
    const sub = await prisma.submission.create({
      data: {
        orgId,
        submitterName: 'Keys',
        source: 'url',
        repoUrl: 'https://github.com/a/b',
        envSealed: sealV1(env),
        envKeys: Object.keys(env),
      },
    });
    const hook = await prisma.webhookEndpoint.create({
      data: {
        orgId,
        url: 'https://hooks.example.com/x',
        events: ['evaluation.completed'],
        secretSealed: sealV1({ secret: `whsec_${run}` }),
      },
    });

    const box = createSecretBox(localKeyProvider(randomBytes(32).toString('base64')), KEY);
    const counts = await rewrapSecrets(prisma, box);
    expect(counts.submissions).toBeGreaterThanOrEqual(1);
    expect(counts.webhooks).toBeGreaterThanOrEqual(1);

    const s = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } });
    const h = await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: hook.id } });
    expect(s.envSealed).toMatch(/^v2:/);
    expect(h.secretSealed).toMatch(/^v2:/);
    expect(await box.open(s.envSealed!)).toEqual(env);
    expect(await box.open(h.secretSealed)).toEqual({ secret: `whsec_${run}` });
    expect(
      await prisma.submission.count({ where: { orgId, envSealed: { startsWith: 'v1:' } } }),
    ).toBe(0);

    // Again: nothing left to do, values unchanged.
    const again = await rewrapSecrets(prisma, box);
    expect(again).toEqual({ submissions: 0, webhooks: 0 });
    expect((await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).envSealed).toBe(
      s.envSealed,
    );
  });
});
