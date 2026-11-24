import { z } from 'zod';

export const DEFAULT_SOURCE_RETENTION_DAYS = 30;

/** Lawful basis the college relies on for student data (DPDP Act 2023); the college decides. */
export const LAWFUL_BASES = ['consent', 'legitimate_use'] as const;

/**
 * `Organization.settings`. Every field is optional in storage; `readOrgSettings` fills defaults,
 * so old rows and partial updates keep working.
 */
export const OrgSettingsSchema = z.object({
  /** Days source and source-derived artefacts are kept after a run finishes (0 = removed then). */
  sourceRetentionDays: z.number().int().min(0).max(365).default(DEFAULT_SOURCE_RETENTION_DAYS),
  /** Shown on every student page: who students contact about their data. */
  grievanceContact: z.string().trim().max(300).nullable().default(null),
  lawfulBasis: z.enum(LAWFUL_BASES).nullable().default(null),
  /** Off sends nothing to an AI provider for this org. */
  aiAllowed: z.boolean().default(true),
  /** Workspace domains whose Google accounts may join (see domainJoin). */
  allowedDomains: z.array(z.string().trim().toLowerCase().max(253)).max(20).default([]),
  /** New users from allowed domains join as evaluators without an invite. */
  domainJoin: z.boolean().default(false),
});
export type OrgSettings = z.infer<typeof OrgSettingsSchema>;

/** Settings from the stored JSON, with defaults for anything missing or invalid. */
export function readOrgSettings(raw: unknown): OrgSettings {
  const parsed = OrgSettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : OrgSettingsSchema.parse({});
}

/** Body of `PATCH /org/settings`: any subset. */
export const UpdateOrgSettingsSchema = z
  .object({
    sourceRetentionDays: z.number().int().min(0).max(365),
    grievanceContact: z.string().trim().max(300).nullable(),
    lawfulBasis: z.enum(LAWFUL_BASES).nullable(),
    aiAllowed: z.boolean(),
    allowedDomains: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, 'A domain such as college.edu'),
      )
      .max(20),
    domainJoin: z.boolean(),
  })
  .partial()
  .strict();

/** Body of `POST /org/erasure`. */
export const ErasureSchema = z.strictObject({ studentRef: z.string().trim().min(3).max(320) });

/** Shown on viva and student report pages. */
export type PrivacyNotice = {
  organization: string;
  grievanceContact: string | null;
  lawfulBasis: (typeof LAWFUL_BASES)[number] | null;
  sourceRetentionDays: number;
  /** Whether an AI provider processes this student's code and answers. */
  aiUsed: boolean;
};
