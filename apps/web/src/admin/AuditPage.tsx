/**
 * The audit log: who viewed and changed what. Admins see the org; evaluators see their own
 * actions and entries about evaluations they can open (the server decides).
 */
import { useInfiniteQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Button, buttonClass } from '../ui/Button';

type Entry = {
  id: string;
  at: string;
  action: string;
  target: string | null;
  actor: { email: string; name: string | null } | null;
  evaluationId: string | null;
  subject: { submitterName?: string; evaluationId?: string } | null;
  before: unknown;
  after: unknown;
  note: string | null;
};

const ACTIONS: Array<[string, string]> = [
  ['', 'All actions'],
  ['report.viewed', 'Report viewed'],
  ['share.viewed', 'Shared link opened'],
  ['score.override', 'Score override'],
  ['score.override_removed', 'Override removed'],
  ['score.rubric_changed', 'Weights changed'],
  ['viva.grade_override', 'Viva grade override'],
  ['evaluation.created', 'Evaluation started'],
  ['evaluation.deleted', 'Evaluation deleted'],
  ['env.set', '.env values set'],
  ['share.created', 'Link created'],
  ['share.revoked', 'Link revoked'],
  ['export.pdf', 'PDF downloaded'],
  ['export.csv', 'CSV exported'],
  ['user.invited', 'User invited'],
  ['user.role_changed', 'Role changed'],
  ['user.removed', 'User removed'],
  ['auth.signed_in', 'Signed in'],
  ['retention.purged', 'Source removed'],
  ['erasure.completed', 'Erasure'],
  ['org.settings_changed', 'Settings changed'],
  ['score.rubric_set_at_submission', 'Weights set at submission'],
  ['score.rubric_reset', 'Weights reset'],
  ['viva.grade_override_removed', 'Viva override removed'],
  ['cohort.member_added', 'Member added'],
  ['cohort.member_removed', 'Member removed'],
  ['cohort.rubric_changed', 'Cohort weights changed'],
  ['cohort.submissions_imported', 'Class list imported'],
  ['cohort.deleted', 'Cohort deleted'],
  ['submission.deleted', 'Submission deleted'],
  ['webhook.created', 'Webhook added'],
  ['webhook.deleted', 'Webhook removed'],
  ['user.invite_revoked', 'Invite revoked'],
  ['audit.exported', 'Audit log exported'],
];
const LABEL = Object.fromEntries(ACTIONS);

/** One short line about what changed, from the entry's before/after. */
function detail(e: Entry): string {
  const a = (e.after ?? {}) as Record<string, unknown>;
  const b = (e.before ?? {}) as Record<string, unknown>;
  if (e.action === 'score.override') return `${e.target}: ${b.raw} → ${a.override}`;
  if (e.action === 'viva.grade_override') return `${e.target}: ${String(a.grade)}`;
  if (e.action === 'user.role_changed') return `${e.target}: ${a.from} → ${a.to}`;
  if (e.action === 'env.set') return `keys ${(a.keys as string[] | undefined)?.join(', ') ?? ''}`;
  if (e.action === 'retention.purged')
    return `${a.evaluations ?? 0} evaluations, ${a.files ?? 0} files`;
  if (e.action === 'report.viewed' || e.action === 'share.viewed') return String(a.audience ?? '');
  return e.target ?? '';
}

export function AuditPage() {
  const [action, setAction] = useState('');
  const entries = useInfiniteQuery({
    queryKey: ['audit', action],
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      api<{ items: Entry[]; nextCursor: string | null }>(
        `/org/audit?limit=50${action ? `&action=${encodeURIComponent(action)}` : ''}${
          pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''
        }`,
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = entries.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em]">Audit log</h1>
          <p className="mt-1 text-fg-2">Who viewed and changed scores, reports and access</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Action"
            value={action}
            onChange={(e) => setAction(e.target.value)}
            className="h-9 rounded-lg border border-line bg-bg px-3 text-fg focus:outline-2 focus:outline-bracket"
          >
            {ACTIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          <a
            href={`/api/org/audit.csv${action ? `?action=${encodeURIComponent(action)}` : ''}`}
            download
            className={buttonClass('secondary')}
          >
            <Download size={16} strokeWidth={1.5} />
            CSV
          </a>
        </div>
      </header>

      <div className="overflow-x-auto rounded-xl bg-surface ring-1 ring-line ring-inset">
        <table className="w-full min-w-[720px] border-collapse text-left">
          <thead>
            <tr className="text-xs text-fg-3">
              {['When', 'Who', 'What', 'About', 'Detail'].map((h) => (
                <th key={h} className="border-b border-line px-4 py-3 font-normal">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id} className="align-top">
                <td className="border-b border-line px-4 py-2.5 font-mono text-xs whitespace-nowrap text-fg-2">
                  {new Date(e.at).toLocaleString()}
                </td>
                <td className="max-w-[200px] truncate border-b border-line px-4 py-2.5 text-[13px]">
                  {e.actor ? (
                    (e.actor.name ?? e.actor.email)
                  ) : (
                    <span className="text-fg-3">System or link</span>
                  )}
                </td>
                <td className="border-b border-line px-4 py-2.5 text-[13px]">
                  {LABEL[e.action] ?? e.action}
                </td>
                <td className="max-w-[200px] truncate border-b border-line px-4 py-2.5 text-[13px]">
                  {e.evaluationId ? (
                    <Link
                      to={`/evaluations/${e.evaluationId}`}
                      className="underline underline-offset-2"
                    >
                      {e.subject?.submitterName ?? 'Evaluation'}
                    </Link>
                  ) : (
                    (e.subject?.submitterName ?? <span className="text-fg-3">–</span>)
                  )}
                </td>
                <td className="max-w-[280px] border-b border-line px-4 py-2.5 text-[13px] text-fg-2">
                  <span className="line-clamp-2 break-words">
                    {detail(e)}
                    {e.note ? ` · “${e.note}”` : ''}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {entries.isPending && <p className="px-4 py-3 text-fg-3">Loading</p>}
        {entries.data && !rows.length && <p className="px-4 py-3 text-fg-2">No entries</p>}
      </div>
      {entries.hasNextPage && (
        <div>
          <Button
            disabled={entries.isFetchingNextPage}
            onClick={() => void entries.fetchNextPage()}
          >
            {entries.isFetchingNextPage ? 'Loading' : 'Load more'}
          </Button>
        </div>
      )}
    </div>
  );
}
