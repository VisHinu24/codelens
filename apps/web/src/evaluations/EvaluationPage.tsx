import type { EvaluationView, StageView } from '@codelens/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Flag } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import { Button, buttonClass } from '../ui/Button';
import {
  BAND_LABEL,
  formatDuration,
  repoName,
  RUN_LABEL,
  shortCommit,
  STAGE_LABEL,
  STATE_LABEL,
} from './stages';

function headline(e: EvaluationView) {
  if (e.status === 'queued') return 'Queued';
  if (e.status === 'running') return 'Evaluating';
  if (e.status === 'cancelled') return 'Cancelled';
  if (e.status === 'failed') return 'Evaluation incomplete';
  const run = e.runResult ? RUN_LABEL[e.runResult] : 'Finished';
  return e.score ? `${run} · ${BAND_LABEL[e.score.band] ?? e.score.band}` : run;
}

function summary(e: EvaluationView) {
  const current = e.stages.find((s) => s.state === 'running');
  if (e.status === 'queued') return 'Waiting for a free sandbox. Nothing has run yet.';
  if (e.status === 'running') {
    return current
      ? `Running ${STAGE_LABEL[current.name].toLowerCase()}. Finished stages are saved as they complete.`
      : 'Moving to the next stage.';
  }
  if (e.status === 'failed') {
    const failed = e.stages.find((s) => s.state === 'failed');
    return failed
      ? `${STAGE_LABEL[failed.name]} failed. Finished stages are kept, so a retry resumes there.`
      : 'The run stopped before it finished.';
  }
  if (e.failureReason) return `The project didn't run: ${e.failureReason}.`;
  const skipped = e.stages.filter((s) => s.state === 'skipped').length;
  const failed = e.stages.filter((s) => s.state === 'failed').length;
  if (!skipped && !failed) return 'All stages completed.';
  const parts = [skipped ? `${skipped} skipped` : '', failed ? `${failed} failed` : ''];
  return `Finished with ${parts.filter(Boolean).join(' and ')}. The pipeline below shows why.`;
}

function StageIcon({ state }: { state: StageView['state'] }) {
  if (state === 'completed') return <Check size={16} strokeWidth={1.5} />;
  if (state === 'failed') return <i className="ml-[5px] block size-1.5 rotate-45 bg-fg" />;
  if (state === 'running') return <i className="ml-[5px] block size-1.5 rounded-full bg-current" />;
  return <i className="ml-[5px] block size-1.5 rounded-full ring-1 ring-fg-3 ring-inset" />;
}

function StageRow({ stage }: { stage: StageView }) {
  const detail = stage.state === 'failed' ? stage.error : stage.reason;
  const tone =
    stage.state === 'running'
      ? 'bg-lime text-on-lime'
      : stage.state === 'completed'
        ? 'text-fg-2'
        : stage.state === 'failed'
          ? 'text-fg'
          : 'text-fg-3';
  return (
    <li className={`rounded-lg px-2 py-2 ${tone}`}>
      <div className="grid grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-2">
        <StageIcon state={stage.state} />
        <span>{STAGE_LABEL[stage.name]}</span>
        <span className="font-mono text-xs">
          {stage.durationMs !== undefined ? `${formatDuration(stage.durationMs)} · ` : ''}
          {STATE_LABEL[stage.state]}
        </span>
      </div>
      {detail && (
        <p className="mt-1 pl-7 text-[13px] break-words whitespace-pre-wrap text-fg-2">{detail}</p>
      )}
    </li>
  );
}

export function EvaluationPage() {
  const { id = '' } = useParams();
  const client = useQueryClient();
  const evaluation = useQuery({
    queryKey: ['evaluation', id],
    queryFn: () => api<EvaluationView>(`/evaluations/${id}`),
    refetchInterval: (q) => {
      const s = q.state.data?.status;
      return s === 'queued' || s === 'running' ? 2000 : false;
    },
  });
  const retry = useMutation({
    mutationFn: () => api(`/evaluations/${id}/retry`, { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['evaluation', id] });
      void client.invalidateQueries({ queryKey: ['evaluations'] });
    },
  });

  const crumb = (
    <nav className="mb-2 flex flex-wrap gap-2 text-[13px] text-fg-3" aria-label="Breadcrumb">
      <Link to="/evaluations" className="hover:text-fg">
        Evaluations
      </Link>
      {evaluation.data && (
        <>
          <span>/</span>
          <span>{evaluation.data.submission.submitterName}</span>
        </>
      )}
    </nav>
  );

  if (evaluation.isPending)
    return (
      <div>
        {crumb}
        <p className="text-fg-3">Loading evaluation</p>
      </div>
    );
  if (evaluation.isError) {
    const missing =
      evaluation.error instanceof ApiError && [400, 404].includes(evaluation.error.status);
    return (
      <div>
        {crumb}
        <div className="rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
          <h1 className="text-lg font-medium">
            {missing ? 'Evaluation not found' : 'Could not load this evaluation'}
          </h1>
          <p className="mt-1 text-fg-2">
            {missing ? 'Check the link, or open it from Evaluations.' : evaluation.error.message}
          </p>
        </div>
      </div>
    );
  }

  const e = evaluation.data;
  const commit = shortCommit(e.submission.commitSha);
  const vivaReady = e.stages.find((s) => s.name === 'viva')?.state === 'completed';
  const done = e.stages.filter((s) => s.state === 'completed').length;
  // A project that doesn't run keeps the neutral panel, so lime never reads as a pass.
  const lime = !!e.score && e.runResult !== 'failed';

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          {crumb}
          <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em] break-words">
            {e.submission.submitterName}
          </h1>
          <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 font-mono text-xs text-fg-3">
            <span className="break-all">{repoName(e.submission.repoUrl)}</span>
            {commit && <span>{commit}</span>}
            {e.submission.branch && <span>{e.submission.branch}</span>}
            {e.durationMs !== null && <span>{formatDuration(e.durationMs)}</span>}
            {e.rerunOf && <span>re-run</span>}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {e.status === 'failed' && (
            <Button variant="primary" disabled={retry.isPending} onClick={() => retry.mutate()}>
              {retry.isPending ? 'Retrying' : 'Retry'}
            </Button>
          )}
          {vivaReady && (
            <Link to={`/evaluations/${id}/viva`} className={buttonClass('secondary')}>
              Viva
            </Link>
          )}
          {e.score && (
            <Link to={`/evaluations/${id}/score`} className={buttonClass('primary')}>
              Score breakdown
            </Link>
          )}
        </div>
      </header>

      {retry.isError && (
        <p role="alert" className="rounded-lg bg-invert px-4 py-3 text-on-invert">
          {retry.error.message}
        </p>
      )}

      <section className="grid overflow-hidden rounded-2xl bg-surface ring-1 ring-line ring-inset md:grid-cols-[minmax(0,1fr)_280px]">
        <div className="flex min-w-0 flex-col justify-center gap-3 p-6">
          <h2 className="text-[34px] leading-[38px] font-medium tracking-[-0.025em] md:text-[44px] md:leading-[48px]">
            {headline(e)}
          </h2>
          <p className="max-w-[62ch] text-[15px] leading-[22px] break-words text-fg-2">
            {summary(e)}
          </p>
        </div>
        <div
          className={`flex flex-row items-end justify-between gap-6 px-6 py-5 md:min-h-44 md:flex-col md:items-stretch ${
            lime ? 'bg-lime text-on-lime' : 'bg-raised text-fg'
          }`}
        >
          <span className="text-[13px]">Score of 100</span>
          <strong className="text-[52px] leading-[52px] font-medium tracking-[-0.04em] tabular-nums md:text-[68px] md:leading-[64px]">
            {e.score ? e.score.total.toFixed(1) : '–'}
          </strong>
          <small className="font-mono text-xs">{done} of 9 stages</small>
        </div>
      </section>

      {!!e.score?.redFlags && (
        <Link
          to={`/evaluations/${id}/score`}
          className="flex items-center gap-3 rounded-xl bg-invert px-4 py-3 text-on-invert"
        >
          <Flag size={16} strokeWidth={1.5} />
          <span className="font-medium">
            {e.score.redFlags} red {e.score.redFlags === 1 ? 'flag needs' : 'flags need'} review
          </span>
        </Link>
      )}

      <section className="grid gap-3">
        <h2 className="text-lg font-medium">Pipeline</h2>
        <ol className="grid gap-0.5 rounded-xl bg-surface p-3 ring-1 ring-line ring-inset">
          {e.stages.map((s) => (
            <StageRow key={s.name} stage={s} />
          ))}
        </ol>
      </section>
    </div>
  );
}
