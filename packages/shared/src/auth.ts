import { z } from 'zod';

export const USER_ROLES = ['admin', 'evaluator', 'student'] as const;
export type UserRoleName = (typeof USER_ROLES)[number];

/** Response of `GET /auth/me`. */
export type AuthUser = {
  id: string;
  email: string;
  name: string | null;
  role: UserRoleName;
  orgId: string;
  orgName: string;
};

/** Response of `GET /auth/options`: what the sign-in page can offer. */
export type AuthOptions = { google: boolean; devLogin: boolean };

/** Messages for `/sign-in?error=…` after a refused Google sign-in. */
export const SIGN_IN_ERRORS: Record<string, string> = {
  not_invited: 'This Google account has no access. Ask your college admin for an invite',
  account_conflict: 'This email is already linked to a different Google account',
  ambiguous_student: 'This email is registered at more than one college. Ask your evaluator',
  google: 'Google sign-in did not finish. Try again',
  expired: 'The sign-in took too long. Try again',
};

export const DevLoginSchema = z.strictObject({ email: z.email().max(320) });
