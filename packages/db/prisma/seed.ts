import { DEFAULT_RUBRIC } from '@codelens/shared';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const DEFAULT_ORG_ID = 'org_default';

async function main() {
  const org = await prisma.organization.upsert({
    where: { id: DEFAULT_ORG_ID },
    update: {},
    create: { id: DEFAULT_ORG_ID, name: 'CodeLens Default' },
  });

  await prisma.rubric.upsert({
    where: {
      orgId_name_version: {
        orgId: org.id,
        name: DEFAULT_RUBRIC.name,
        version: DEFAULT_RUBRIC.version,
      },
    },
    update: {
      weights: DEFAULT_RUBRIC.weights,
      thresholds: DEFAULT_RUBRIC.thresholds,
      isDefault: true,
    },
    create: {
      orgId: org.id,
      name: DEFAULT_RUBRIC.name,
      version: DEFAULT_RUBRIC.version,
      weights: DEFAULT_RUBRIC.weights,
      thresholds: DEFAULT_RUBRIC.thresholds,
      isDefault: true,
    },
  });

  await prisma.user.upsert({
    where: { email: 'admin@codelens.local' },
    update: {},
    create: { orgId: org.id, email: 'admin@codelens.local', name: 'Local Admin', role: 'admin' },
  });

  console.log(`Seeded org "${org.name}" with the default rubric and a local admin.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
