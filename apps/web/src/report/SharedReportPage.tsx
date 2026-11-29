import type { PrivacyNotice as PrivacyNoticeData, ReportView } from '@codelens/shared';
import { PrivacyNotice } from '../student/PrivacyNotice';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useParams } from 'react-router-dom';
import { api } from '../api';
import { ReportBody } from './ReportBody';

function Brand() {
  return (
    <div className="flex items-center gap-2 text-[17px] font-medium">
      <svg viewBox="0 0 24 24" fill="none" className="size-[22px]" aria-hidden="true">
        <path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5" stroke="currentColor" strokeWidth="2" />
        <circle cx="12" cy="12" r="3.5" fill="var(--lime)" />
      </svg>
      CodeLens
    </div>
  );
}

/** A read-only report opened from a link. It shows only what the server sent for that link. */
export function SharedReportPage() {
  const { token = '' } = useParams();
  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    const referrer = document.createElement('meta');
    referrer.name = 'referrer';
    referrer.content = 'no-referrer';
    document.head.append(meta, referrer);
    return () => {
      meta.remove();
      referrer.remove();
    };
  }, []);
  const report = useQuery({
    queryKey: ['shared', token],
    queryFn: () =>
      api<ReportView & { privacy?: PrivacyNoticeData }>(`/shared/${encodeURIComponent(token)}`),
    retry: false,
    refetchOnMount: 'always',
    gcTime: 0,
  });

  return (
    <div className="min-h-screen px-[max(16px,env(safe-area-inset-right))] pb-12">
      <div className="mx-auto max-w-[1180px]">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
          <Brand />
          {report.data && (
            <span className="text-[13px] text-fg-3">
              Read-only {report.data.audience === 'student' ? 'feedback' : 'report'}
            </span>
          )}
        </header>
        <main className="pt-6">
          {report.isPending && <p className="text-fg-3">Loading report</p>}
          {report.isError && (
            <div className="rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
              <h1 className="text-lg font-medium">This link is not valid</h1>
              <p className="mt-1 text-fg-2">
                It may have expired or been revoked. Ask your evaluator for a new one.
              </p>
            </div>
          )}
          {report.data && (
            <div className="grid gap-6">
              <ReportBody report={report.data} />
              <PrivacyNotice notice={report.data.privacy} />
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
