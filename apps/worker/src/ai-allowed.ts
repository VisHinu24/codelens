/**
 * Whether student code and answers of this submission may go to an AI provider (DPDP): not when
 * the org turned AI off, and not for a cohort that may include students under 18.
 * Returns the reason AI is off for it, or null.
 */
import type { PrismaClient } from '@codelens/db';
import { readOrgSettings } from '@codelens/shared';

export async function aiBlockedReason(
  prisma: PrismaClient,
  submission: { orgId: string; cohortId: string | null },
): Promise<string | null> {
  const [org, cohort] = await Promise.all([
    prisma.organization.findUnique({
      where: { id: submission.orgId },
      select: { settings: true },
    }),
    submission.cohortId
      ? prisma.cohort.findUnique({
          where: { id: submission.cohortId },
          select: { includesMinors: true },
        })
      : null,
  ]);
  if (org && !readOrgSettings(org.settings).aiAllowed) {
    return 'AI is turned off for this organization';
  }
  if (cohort?.includesMinors) {
    return 'AI is off for this cohort: it may include students under 18';
  }
  return null;
}
