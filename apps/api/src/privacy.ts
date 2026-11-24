/**
 * The privacy notice students see on viva and report pages (DPDP Act 2023): who processes their
 * data and why, how long source is kept, whether AI sees it, and whom to contact. The college
 * (the data fiduciary) fills in the contact and lawful basis in Settings.
 */
import type { PrismaClient } from '@codelens/db';
import { readOrgSettings, type PrivacyNotice } from '@codelens/shared';

export async function privacyNotice(
  prisma: PrismaClient,
  evaluationId: string,
): Promise<PrivacyNotice | null> {
  const row = await prisma.evaluation.findUnique({
    where: { id: evaluationId },
    select: {
      submission: {
        select: {
          org: { select: { name: true, settings: true } },
          cohort: { select: { includesMinors: true } },
        },
      },
    },
  });
  if (!row) return null;
  const s = readOrgSettings(row.submission.org.settings);
  return {
    organization: row.submission.org.name,
    grievanceContact: s.grievanceContact,
    lawfulBasis: s.lawfulBasis,
    sourceRetentionDays: s.sourceRetentionDays,
    aiUsed: s.aiAllowed && !row.submission.cohort?.includesMinors,
  };
}
