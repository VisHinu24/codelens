import type { PrivacyNotice as Notice } from '@codelens/shared';

/** What happens to a student's data, and whom to ask (DPDP Act 2023). */
export function PrivacyNotice({ notice }: { notice: Notice | null | undefined }) {
  if (!notice) return null;
  const kept =
    notice.sourceRetentionDays === 0
      ? 'Your source code is deleted as soon as the evaluation ends.'
      : `Your source code is deleted ${notice.sourceRetentionDays} days after the evaluation.`;
  return (
    <aside
      aria-label="How your data is used"
      className="rounded-xl bg-surface px-5 py-4 text-[13px] leading-5 text-fg-2 ring-1 ring-line ring-inset"
    >
      <h2 className="mb-1 font-medium text-fg">How your data is used</h2>
      <p>
        {notice.organization} uses CodeLens to evaluate your project. CodeLens processes your code,
        results{notice.aiUsed ? ' and viva answers' : ''} only for {notice.organization}. {kept}{' '}
        Your report is kept until {notice.organization} deletes it.{' '}
        {notice.aiUsed
          ? 'An AI service outside India reads parts of your code and answers to write feedback; it does not keep or train on them.'
          : 'No AI service reads your code or answers.'}
      </p>
      <p className="mt-1">
        {notice.grievanceContact
          ? `Questions, corrections or deletion requests: ${notice.grievanceContact}`
          : `For questions, corrections or deletion requests, contact ${notice.organization}.`}
      </p>
    </aside>
  );
}
