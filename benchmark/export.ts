/**
 * Writes every evaluation in this install to a bundle folder (rows + stored files), so another
 * install can add them with `importBundle`. The remote-evaluation workflow runs this after a
 * single repo, and the dev API imports the result.
 *
 *   npm run bench:export -- <folder>
 */
import { prisma } from '@codelens/db';
import { exportBundle } from '@codelens/report';
import { createStorage, storageConfigFromEnv } from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { resolve } from 'node:path';

const dir = resolve(process.argv[2] ?? 'bundle');
const env = parseEnv(ServerEnvSchema, process.env);
const storage = createStorage(storageConfigFromEnv(env));
try {
  const bundle = await exportBundle({ prisma, storage, orgId: env.DEFAULT_ORG_ID, dir });
  console.log(
    `Exported ${bundle.evaluationIds.length} evaluation(s), ${bundle.objects.length} files to ${dir}`,
  );
} finally {
  storage.destroy();
  await prisma.$disconnect();
}
