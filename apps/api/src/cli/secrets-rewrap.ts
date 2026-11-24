/**
 * Re-wraps v1 secrets as v2 with the configured key provider (KEY_PROVIDER / GCP_KMS_KEY).
 * ENV_ENCRYPTION_KEY must still be set so the v1 values can be opened.
 *
 *   npm run secrets:rewrap
 */
import { prisma } from '@codelens/db';
import { secretBoxFromEnv } from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { rewrapSecrets } from '../secrets-rewrap';

const env = parseEnv(ServerEnvSchema, process.env);
try {
  const box = secretBoxFromEnv(env);
  if (!box || !env.ENV_ENCRYPTION_KEY) {
    throw new Error('Set ENV_ENCRYPTION_KEY (to open v1 values) and a key provider');
  }
  const counts = await rewrapSecrets(prisma, box);
  console.log(
    `Re-wrapped ${counts.submissions} submission .env value sets and ${counts.webhooks} webhook secrets with ${box.provider}.`,
  );
} finally {
  await prisma.$disconnect();
}
