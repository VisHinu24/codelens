/**
 * A student's own reports, in the student view. The server decides what "own" means (their
 * signed-in email is the submission's student reference) and what the student view hides.
 */
import type { PrivacyNotice as PrivacyNoticeData, ReportView } from '@codelens/shared';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api';
import { BAND_LABEL, repoName, RUN_LABEL } from '../evaluations/stages';
import { ReportBody } from '../report/ReportBody';
import { PrivacyNotice } from './PrivacyNotice';

type MyReport = {
  evaluationId: string;
  repoUrl: string | null;
  cohort: string | null;
  finishedAt: string | null;
  total: number | null;
  band: string | null;
  runResult: keyof typeof RUN_LABEL | null;
};

export function MyReportsPage() {
  const reports = useQuery({
    queryKey: ['me', 'reports'],
    queryFn: () => api<{ items: MyReport[] }>('/me/reports'),
  });

  return (
    <div className="grid max-w-[760px] grid-cols-[minmax(0,1fr)] gap-6">
      <header>
        <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em]">My reports</h1>
        <p className="mt-1 text-fg-2">Feedback on the projects you submitted</p>
      </header>
      {reports.isPending && <p className="text-fg-3">Loading</p>}
      {reports.data && !reports.data.items.length && (
        <p className="rounded-xl bg-surface px-5 py-4 text-fg-2 ring-1 ring-line ring-inset">
          No finished reports yet. They appear here once your evaluator's run is done
        </p>
      )}
      {!!reports.data?.items.length && (
        <ul className="grid overflow-hidden rounded-xl bg-surface ring-1 ring-line ring-inset">
          {reports.data.items.map((r) => (
            <li key={r.evaluationId} className="border-t border-line first:border-t-0">
              <Link
                to={`/my-reports/${r.evaluationId}`}
                className="grid grid-cols-[minmax(0,1fr)_auto_16px] items-center gap-3 px-5 py-4 transition-colors duration-150 hover:bg-raised"
              >
                <span className="min-w-0">
                  <span className="block truncate font-mono text-[13px]">
                    {repoName(r.repoUrl)}
                  </span>
                  <span className="block truncate text-[13px] text-fg-3">
                    {[r.cohort, r.finishedAt && new Date(r.finishedAt).toLocaleDateString()]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                <span className="text-right text-[13px] text-fg-2">
                  {r.runResult ? RUN_LABEL[r.runResult] : ''}
                  {r.band ? ` · ${BAND_LABEL[r.band] ?? r.band}` : ''}
                  {r.total !== null && (
                    <span className="ml-2 font-mono text-fg tabular-nums">
                      {r.total.toFixed(1)}
                    </span>
                  )}
                </span>
                <ChevronRight size={16} strokeWidth={1.5} className="text-fg-3" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function MyReportPage() {
  const { id = '' } = useParams();
  const report = useQuery({
    queryKey: ['me', 'report', id],
    queryFn: () =>
      api<ReportView & { privacy?: PrivacyNoticeData }>(`/me/reports/${encodeURIComponent(id)}`),
    retry: false,
  });
  return (
    <div className="grid gap-4">
      <Link to="/my-reports" className="text-[13px] text-fg-3 hover:text-fg">
        My reports
      </Link>
      {report.isPending && <p className="text-fg-3">Loading report</p>}
      {report.isError && (
        <p className="rounded-xl bg-surface px-5 py-4 text-fg-2 ring-1 ring-line ring-inset">
          This report isn't available
        </p>
      )}
      {report.data && <ReportBody report={report.data} />}
      {report.data && <PrivacyNotice notice={report.data.privacy} />}
    </div>
  );
}
