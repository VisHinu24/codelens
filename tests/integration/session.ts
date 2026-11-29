/**
 * Signed-in test clients. Every API route needs a session (Phase 15), so tests sign in through
 * the development login and keep the cookie in a supertest agent.
 */
import { prisma } from '@codelens/db';
import type { Express } from 'express';
import request from 'supertest';

/** The seeded admin of the default org. */
export const SEEDED_ADMIN = 'admin@codelens.local';

export async function signedIn(app: Express, email = SEEDED_ADMIN) {
  const agent = request.agent(app);
  await agent.post('/auth/dev-login').send({ email }).expect(204);
  return agent;
}

/** A user (and their org, if new) for cross-org and role tests. */
export async function userIn(
  orgId: string,
  role: 'admin' | 'evaluator' | 'student' = 'admin',
  email = `${role}@${orgId.replace(/_/g, '-')}.test`,
) {
  await prisma.organization.upsert({
    where: { id: orgId },
    update: {},
    create: { id: orgId, name: `Test org ${orgId}` },
  });
  await prisma.user.upsert({
    where: { email },
    update: { orgId, role },
    create: { orgId, email, role },
  });
  return email;
}
