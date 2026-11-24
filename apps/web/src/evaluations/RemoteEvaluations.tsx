/**
 * Development only (rendered behind `import.meta.env.DEV`): evaluate the pasted repo on GitHub
 * Actions under gVisor instead of this machine. The API starts the workflow, and imports each
 * finished run into this install, where it opens like any other evaluation.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../api';
import { Button } from '../ui/Button';
import { checkRepoUrl } from './form';
import { repoName } from './stages';

type RemoteRun = {
  requestId: string;
  repoUrl: string;
  runUrl: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  evaluationId: string | null;
  importing: boolean;
  error: string | null;
};

/** Settled: nothing more will change without a new run. */
const settled = (r: RemoteRun) => !!r.evaluationId || !!r.error;

function stateOf(r: RemoteRun): { label: string; live: boolean } {
  if (r.evaluationId) return { label: 'Ready', live: false };
  if (r.error) return { label: r.error, live: false };
  if (r.importing || r.status === 'completed') return { label: 'Importing results', live: true };
  if (r.status === 'in_progress') return { label: 'Running on GitHub', live: true };
  return { label: 'Waiting for a GitHub runner', live: true };
}

export function RemoteEvaluations({ repoUrl }: { repoUrl: string }) {
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const runs = useQuery({
    queryKey: ['remote-evaluations'],
    queryFn: () => api<{ runs: RemoteRun[] }>('/dev/remote-evaluations'),
    // 404 means "not configured"; anything else may be the API restarting, so try again.
    retry: (count, e) => !(e instanceof ApiError && e.status === 404) && count < 3,
    retryDelay: 2000,
    refetchInterval: (q) => (q.state.data?.runs.some((r) => !settled(r)) ? 15_000 : false),
  });
  const start = useMutation({
    mutationFn: (url: string) =>
      api<{ requestId: string }>('/dev/remote-evaluations', {
        method: 'POST',
        body: { repoUrl: url },
      }),
    onSuccess: () => {
      // GitHub lists a new run a few seconds after it is started.
      setTimeout(() => void client.invalidateQueries({ queryKey: ['remote-evaluations'] }), 4000);
    },
    onError: (e) => setError(e instanceof Error ? e.message : 'Could not start the run'),
  });
  const notConfigured = runs.error instanceof ApiError && runs.error.status === 404;

  return (
    <section className="grid gap-3 rounded-xl bg-surface p-4 ring-1 ring-line ring-inset">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-medium">
            Run on GitHub Actions{' '}
            <span className="ml-1 rounded bg-raised px-1.5 py-0.5 font-mono text-xs font-normal text-fg-3">
              development
            </span>
          </h2>
          <p className="mt-1 text-[13px] text-fg-2">
            Evaluates the URL above under gVisor on GitHub instead of this machine, then adds the
            result here. Takes about 10 to 15 minutes
          </p>
        </div>
        {!notConfigured && (
          <Button
            disabled={start.isPending || runs.isLoading || !!runs.error}
            onClick={() => {
              setError(null);
              const checked = checkRepoUrl(repoUrl);
              if ('error' in checked) return setError(checked.error);
              start.mutate(checked.url);
            }}
          >
            {start.isPending ? 'Starting' : 'Run on GitHub'}
          </Button>
        )}
      </div>

      {notConfigured ? (
        <p className="rounded-lg bg-raised px-3 py-2 text-[13px] text-fg-2">
          Set <code className="font-mono text-xs">GITHUB_TOKEN</code> and{' '}
          <code className="font-mono text-xs">GITHUB_REPO</code> in{' '}
          <code className="font-mono text-xs">.env</code> and restart the API to turn this on
        </p>
      ) : runs.error ? (
        <p className="rounded-lg bg-raised px-3 py-2 text-[13px] text-fg-2">{runs.error.message}</p>
      ) : null}
      {error && (
        <p role="alert" className="rounded-lg bg-invert px-3 py-2 text-[13px] text-on-invert">
          {error}
        </p>
      )}
      {start.isSuccess && !runs.data?.runs.some((r) => r.requestId === start.data.requestId) && (
        <p className="text-[13px] text-fg-2">Started. It appears below once GitHub lists it</p>
      )}

      {!!runs.data?.runs.length && (
        <ul className="grid">
          {runs.data.runs.slice(0, 8).map((r) => {
            const state = stateOf(r);
            return (
              <li
                key={r.requestId}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-t border-line py-2.5 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
              >
                <span className="truncate font-mono text-xs">{repoName(r.repoUrl)}</span>
                <span className="inline-flex items-center gap-1.5 text-[13px] text-fg-2 max-sm:col-span-2 max-sm:row-start-2">
                  <i
                    className={`block size-1.5 rounded-full ${state.live ? 'bg-lime' : r.evaluationId ? 'bg-fg' : 'ring-1 ring-fg-3 ring-inset'}`}
                  />
                  {state.label}
                </span>
                <span className="flex items-center justify-end gap-3 text-[13px]">
                  {r.evaluationId && (
                    <Link
                      to={`/evaluations/${r.evaluationId}`}
                      className="font-medium underline underline-offset-2"
                    >
                      Open report
                    </Link>
                  )}
                  <a
                    href={r.runUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-0.5 text-fg-3 hover:text-fg"
                  >
                    Run
                    <ArrowUpRight size={14} strokeWidth={1.5} />
                  </a>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
