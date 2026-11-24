import type { ReportView } from '@codelens/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import { PdfButton, ShareButton } from '../report/ReportActions';
import { ReportBody } from '../report/ReportBody';
import { Button, buttonClass } from '../ui/Button';

/** One evaluation: live progress while it runs, then the full report. */
export function EvaluationPage() {
  const { id = '' } = useParams();
  const client = useQueryClient();
  const report = useQuery({
    queryKey: ['report', id],
    queryFn: () => api<ReportView>(`/evaluations/${id}/report`),
    staleTime: 0,
    refetchInterval: (q) => {
      const s = q.state.data?.header.status;
      return s === 'queued' || s === 'running' ? 2000 : false;
    },
  });
  const retry = useMutation({
    mutationFn: () => api(`/evaluations/${id}/retry`, { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['report', id] });
      void client.invalidateQueries({ queryKey: ['evaluations'] });
    },
  });

  const navigate = useNavigate();
  const remove = useMutation({
    mutationFn: () => api(`/evaluations/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['evaluations'] });
      navigate('/evaluations', { replace: true });
    },
  });

  const crumb = (
    <nav className="mb-2 flex flex-wrap gap-2 text-[13px] text-fg-3" aria-label="Breadcrumb">
      <Link to="/evaluations" className="hover:text-fg">
        Evaluations
      </Link>
      {report.data && (
        <>
          <span>/</span>
          <span>{report.data.header.submitterName}</span>
        </>
      )}
    </nav>
  );

  if (report.isPending)
    return (
      <div>
        {crumb}
        <p className="text-fg-3">Loading report</p>
      </div>
    );
  if (report.isError) {
    const missing = report.error instanceof ApiError && [400, 404].includes(report.error.status);
    return (
      <div>
        {crumb}
        <div className="rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
          <h1 className="text-lg font-medium">
            {missing ? 'Evaluation not found' : 'Could not load this report'}
          </h1>
          <p className="mt-1 text-fg-2">
            {missing ? 'Check the link, or open it from Evaluations.' : report.error.message}
          </p>
        </div>
      </div>
    );
  }

  const r = report.data;
  const vivaReady = r.stages.find((s) => s.name === 'viva')?.state === 'completed';
  return (
    <div>
      {crumb}
      {(retry.error ?? remove.error) && (
        <p role="alert" className="mb-4 rounded-lg bg-invert px-4 py-3 text-on-invert">
          {(retry.error ?? remove.error)!.message}
        </p>
      )}
      <ReportBody
        report={r}
        actions={
          <>
            {r.header.status === 'failed' && (
              <Button variant="primary" disabled={retry.isPending} onClick={() => retry.mutate()}>
                {retry.isPending ? 'Retrying' : 'Retry'}
              </Button>
            )}
            {vivaReady && (
              <Link to={`/evaluations/${id}/viva`} className={buttonClass('secondary')}>
                Viva
              </Link>
            )}
            {r.verdict.total !== null && (
              <Link to={`/evaluations/${id}/score`} className={buttonClass('secondary')}>
                Adjust score
              </Link>
            )}
            {r.header.status !== 'queued' && r.header.status !== 'running' && (
              <>
                <PdfButton
                  id={id}
                  version={`${r.verdict.total}-${r.verdict.adjusted}-${r.header.finishedAt}`}
                />
                <ShareButton id={id} />
                <Button
                  disabled={remove.isPending}
                  onClick={() => {
                    if (
                      window.confirm(
                        'Delete this evaluation, its report and every stored file? This cannot be undone.',
                      )
                    )
                      remove.mutate();
                  }}
                >
                  {remove.isPending ? 'Deleting' : 'Delete'}
                </Button>
              </>
            )}
          </>
        }
      />
    </div>
  );
}
