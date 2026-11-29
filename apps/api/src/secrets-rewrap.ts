/**
 * Turns every `v1:` secret (one key from ENV_ENCRYPTION_KEY) into `v2:` (envelope encryption
 * with the configured key provider). Safe to run twice: `v2:` values are left alone.
 */
import type { PrismaClient } from '@codelens/db';
import type { SecretBox } from '@codelens/server';

export async function rewrapSecrets(prisma: PrismaClient, box: SecretBox) {
  const counts = { submissions: 0, webhooks: 0 };
  const subs = await prisma.submission.findMany({
    where: { envSealed: { startsWith: 'v1:' } },
    select: { id: true, envSealed: true },
  });
  for (const s of subs) {
    const values = await box.open(s.envSealed!);
    await prisma.submission.update({
      where: { id: s.id },
      data: { envSealed: await box.seal(values) },
    });
    counts.submissions++;
  }
  const hooks = await prisma.webhookEndpoint.findMany({
    where: { secretSealed: { startsWith: 'v1:' } },
    select: { id: true, secretSealed: true },
  });
  for (const h of hooks) {
    const values = await box.open(h.secretSealed);
    await prisma.webhookEndpoint.update({
      where: { id: h.id },
      data: { secretSealed: await box.seal(values) },
    });
    counts.webhooks++;
  }
  return counts;
}
