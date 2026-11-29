import type { EvaluationList, EvaluationListItem } from '@codelens/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ChevronRight, Flag, Plus } from 'lucide-react';
import { useDeferredValue, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Button, buttonClass } from '../ui/Button';
import { formatDuration, repoName, RUN_LABEL, shortCommit, StageStrip } from './stages';

const TABS = [
  ['', 'All runs'],
  ['running', 'Running'],
  ['queued', 'Queued'],
  ['completed', 'Finished'],
  ['failed', 'Stopped'],
] as const;

const isActive = (e: EvaluationListItem) => e.status === 'queued' || e.status === 'running';

function outcome(e: EvaluationListItem) {
  if (e.status === 'queued') return <span className="text-fg-3">Queued</span>;
  if (e.status === 'running') return <span className="font-medium">Running</span>;
  if (e.status === 'failed') return <span className="font-medium">Stopped</span>;
  if (e.status === 'cancelled') return <span className="text-fg-3">Cancelled</span>;
  return (
    <>
      {e.runResult && <span className="text-fg-2">{RUN_LABEL[e.runResult]} </span>}
      {e.score && <span className="font-medium tabular-nums">{e.score.total.toFixed(1)}</span>}
    </>
  );
}

function dayLabel(iso: string) {
  const d = new Date(iso);
  const days = Math.round(
    (new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 86_400_000,
  );
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
}

function Row({ e }: { e: EvaluationListItem }) {
  const time = new Date(e.createdAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const commit = shortCommit(e.submission.commitSha);
  return (
    <Link
      to={`/evaluations/${e.id}`}
      className="grid min-h-14 grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 rounded-lg px-2 py-2 transition-colors duration-150 hover:bg-raised md:grid-cols-[48px_minmax(0,1fr)_112px_72px_136px_16px] md:gap-4 md:px-3"
    >
      <span className="font-mono text-xs text-fg-3">{time}</span>
      <span className="min-w-0">
        <span className="flex items-center gap-1.5">
          <span className="truncate">{e.submission.submitterName}</span>
          {e.score && e.score.redFlags > 0 && (
            <Flag size={14} strokeWidth={1.5} aria-label="Red flag" className="shrink-0" />
          )}
        </span>
        <span className="block truncate font-mono text-xs text-fg-3">
          {repoName(e.submission.repoUrl)}
          {commit ? ` · ${commit}` : ''}
          {e.rerunOf ? ' · re-run' : ''}
        </span>
      </span>
      <span className="col-start-2 row-start-2 md:col-auto md:row-auto">
        <StageStrip stages={e.stages} />
      </span>
      <span className="hidden font-mono text-xs text-fg-3 tabular-nums md:block">
        {formatDuration(e.durationMs)}
      </span>
      <span className="col-start-3 row-span-2 row-start-1 text-right whitespace-nowrap md:col-auto md:row-auto">
        {outcome(e)}
      </span>
      <ChevronRight size={16} strokeWidth={1.5} className="hidden text-fg-3 md:block" />
    </Link>
  );
}

export function EvaluationsPage() {
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const q = useDeferredValue(search.trim());

  const list = useInfiniteQuery({
    queryKey: ['evaluations', { status, q }],
    initialPageParam: '',
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      if (status) params.set('status', status);
      if (q) params.set('q', q);
      if (pageParam) params.set('cursor', pageParam);
      const qs = params.toString();
      return api<EvaluationList>(`/evaluations${qs ? `?${qs}` : ''}`);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: (query) =>
      query.state.data?.pages.some((p) => p.items.some(isActive)) ? 3000 : false,
  });

  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const days = [...new Set(items.map((e) => dayLabel(e.createdAt)))];
  const filtered = !!status || !!q;

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em]">Evaluations</h1>
          <p className="mt-1 text-fg-2">Every pipeline run, newest first</p>
        </div>
        <Link to="/evaluations/new" className={buttonClass('primary')}>
          <Plus size={16} strokeWidth={1.5} />
          New evaluation
        </Link>
      </header>

      <div
        role="group"
        aria-label="Run status"
        className="flex gap-1 overflow-x-auto border-b border-line [scrollbar-width:none]"
      >
        {TABS.map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={status === value}
            onClick={() => setStatus(value)}
            className={`-mb-px h-9 border-b-2 px-3 whitespace-nowrap transition-colors duration-150 hover:text-fg ${
              status === value
                ? 'border-bracket font-medium text-fg'
                : 'border-transparent text-fg-2'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <input
        id="evaluation-search"
        type="search"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Search name, repo or commit"
        aria-label="Search evaluations"
        className="h-9 rounded-lg border border-line bg-bg px-3 placeholder:text-fg-3 focus:outline-2 focus:outline-bracket"
      />

      {list.isPending && <p className="text-fg-3">Loading evaluations</p>}
      {list.isError && (
        <div className="rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
          <p>{list.error.message}</p>
          <Button className="mt-3" onClick={() => void list.refetch()}>
            Try again
          </Button>
        </div>
      )}
      {list.isSuccess && !items.length && (
        <div className="rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
          <h2 className="text-lg font-medium">
            {filtered ? 'No runs match these filters' : 'No evaluations yet'}
          </h2>
          {!filtered && (
            <>
              <p className="mt-1 text-fg-2">Paste a repository URL to get the first report.</p>
              <Link to="/evaluations/new" className={buttonClass('primary', 'mt-4')}>
                New evaluation
              </Link>
            </>
          )}
        </div>
      )}

      {days.map((day) => {
        const rows = items.filter((e) => dayLabel(e.createdAt) === day);
        return (
          <section key={day} className="grid gap-0.5">
            <h2 className="mb-1 flex justify-between border-b border-line px-3 pb-2 font-medium text-fg-2">
              <span>{day}</span>
              <span className="font-mono text-xs font-normal text-fg-3">
                {rows.length} {rows.length === 1 ? 'run' : 'runs'}
              </span>
            </h2>
            {rows.map((e) => (
              <Row key={e.id} e={e} />
            ))}
          </section>
        );
      })}

      {list.hasNextPage && (
        <div>
          <Button disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
            {list.isFetchingNextPage ? 'Loading' : 'Load more'}
          </Button>
        </div>
      )}
    </div>
  );
}
