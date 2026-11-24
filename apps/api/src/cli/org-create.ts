/**
 * Creates an organization with the default rubric and invites its first admin, who then signs
 * in with Google using that email. Replaces the seeded local admin in production.
 *
 *   npm run org:create "Example College" admin@example.edu
 *
 * Arguments are plain words, not flags: PowerShell drops `--`, and npm would take flags itself.
 */
import { prisma } from '@codelens/db';
import { DEFAULT_RUBRIC } from '@codelens/shared';
import { z } from 'zod';

const INVITE_DAYS = 14;
const [name, email] = process.argv.slice(2);
const args = z
  .object({ name: z.string().trim().min(2).max(120), email: z.email().max(320) })
  .safeParse({ name, email });
if (!args.success) {
  console.error('Usage: npm run org:create "College name" admin@college.edu');
  process.exit(1);
}

try {
  const org = await prisma.organization.create({ data: { name: args.data.name } });
  await prisma.rubric.create({
    data: {
      orgId: org.id,
      name: DEFAULT_RUBRIC.name,
      version: DEFAULT_RUBRIC.version,
      weights: DEFAULT_RUBRIC.weights,
      thresholds: DEFAULT_RUBRIC.thresholds,
      isDefault: true,
    },
  });
  await prisma.invite.create({
    data: {
      orgId: org.id,
      email: args.data.email.toLowerCase(),
      role: 'admin',
      expiresAt: new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000),
    },
  });
  await prisma.auditLog.create({
    data: {
      orgId: org.id,
      action: 'user.invited',
      target: args.data.email.toLowerCase(),
      after: { role: 'admin', by: 'org:create' },
    },
  });
  console.log(
    `Created org "${org.name}" (${org.id}). ${args.data.email} can sign in with Google as its admin within ${INVITE_DAYS} days.`,
  );
} finally {
  await prisma.$disconnect();
}
