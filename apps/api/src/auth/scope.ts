/**
 * What the signed-in user can see inside their org. Admins see everything; evaluators see the
 * cohorts they belong to and the one-off submissions they created. Every query for cohorts,
 * submissions or evaluations goes through these filters, so a 404 hides what isn't theirs.
 */
import type { Prisma } from '@codelens/db';
import { currentAuth } from './policy';

export function submissionScope(): Prisma.SubmissionWhereInput {
  const { orgId, role, userId } = currentAuth();
  if (role === 'admin') return { orgId };
  return {
    orgId,
    OR: [{ cohort: { members: { some: { userId } } } }, { cohortId: null, createdById: userId }],
  };
}

export function cohortScope(): Prisma.CohortWhereInput {
  const { orgId, role, userId } = currentAuth();
  return role === 'admin' ? { orgId } : { orgId, members: { some: { userId } } };
}

/** An evaluation the user may see, as a Prisma filter. */
export const evaluationScope = (id: string): Prisma.EvaluationWhereInput => ({
  id,
  submission: submissionScope(),
});
