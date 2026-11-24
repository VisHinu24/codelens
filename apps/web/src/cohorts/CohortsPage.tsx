import type { CohortSummary } from '@codelens/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { Button } from '../ui/Button';

export const BAND_TONE = {
  excellent: 'var(--lime)',
  good: 'var(--earned)',
  average: 'color-mix(in srgb, var(--earned) 58%, transparent)',
  needs_work: 'color-mix(in srgb, var(--earned) 26%, transparent)',
} as const;
export const BAND_NAMES = {
  excellent: 'Excellent',
  good: 'Good',
  average: 'Average',
  needs_work: 'Needs work',
} as const;
const BANDS = ['excellent', 'good', 'average', 'needs_work'] as const;

export const bandOfMedian = (median: number | null) =>
  median === null
    ? null
    : median >= 85
      ? 'Excellent'
      : median >= 70
        ? 'Good'
        : median >= 50
          ? 'Average'
          : 'Needs work';

function ClassCard({ c }: { c: CohortSummary }) {
  const scored = c.stats.scored || 1;
  return (
    <Link
      to={`/cohorts/${c.id}`}
      className="flex min-w-0 flex-col gap-5 rounded-2xl bg-surface p-5 ring-1 ring-line transition-colors duration-150 ring-inset hover:bg-raised"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl leading-7 font-medium break-words">{c.name}</h2>
          <p className="text-[13px] text-fg-3">
            {c.rubric.custom ? `${c.rubric.name} rubric, v${c.rubric.version}` : 'Default rubric'}
          </p>
        </div>
        <ChevronRight size={16} strokeWidth={1.5} className="mt-1 shrink-0 text-fg-3" />
      </div>
      <div className="flex items-baseline gap-2">
        <strong className="text-[44px] leading-[44px] font-medium tracking-[-0.03em] tabular-nums">
          {c.stats.median === null ? '–' : c.stats.median.toFixed(1)}
        </strong>
        <span className="text-fg-2">
          {c.stats.median === null ? 'no scores yet' : `median · ${bandOfMedian(c.stats.median)}`}
        </span>
      </div>
      <div className="grid gap-2">
        <div
          role="img"
          aria-label="Band distribution"
          className="flex h-3 gap-px overflow-hidden rounded bg-track"
        >
          {BANDS.filter((b) => c.stats.bands[b]).map((b) => (
            <i
              key={b}
              className="block"
              style={{
                width: `${(c.stats.bands[b] * 100) / scored}%`,
                background: BAND_TONE[b],
              }}
            />
          ))}
        </div>
        <div className="grid grid-cols-4 gap-1 text-xs text-fg-3">
          {BANDS.map((b) => (
            <span key={b}>
              <b className="block text-sm font-medium text-fg tabular-nums">{c.stats.bands[b]}</b>
              {BAND_NAMES[b]}
            </span>
          ))}
        </div>
      </div>
      <div className="mt-auto flex flex-wrap justify-between gap-2 border-t border-line pt-3 text-[13px] text-fg-3">
        <span>
          {c.stats.scored} of {c.stats.submissions} scored
          {c.stats.redFlagged ? ` · ${c.stats.redFlagged} flagged` : ''}
        </span>
        {c.deadline && <span>Due {new Date(c.deadline).toLocaleDateString()}</span>}
      </div>
    </Link>
  );
}

export function CohortsPage() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [deadline, setDeadline] = useState('');
  const [minors, setMinors] = useState(false);
  const list = useQuery({
    queryKey: ['cohorts'],
    queryFn: () => api<{ items: CohortSummary[] }>('/cohorts'),
  });
  const create = useMutation({
    mutationFn: () =>
      api<CohortSummary>('/cohorts', {
        method: 'POST',
        body: {
          name: name.trim(),
          ...(deadline ? { deadline: new Date(`${deadline}T23:59:59`).toISOString() } : {}),
          includesMinors: minors,
        },
      }),
    onSuccess: (c) => {
      void client.invalidateQueries({ queryKey: ['cohorts'] });
      navigate(`/cohorts/${c.id}`);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) create.mutate();
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em]">Cohorts</h1>
          <p className="mt-1 text-fg-2">
            Classes and events you grade together, each with its own rubric
          </p>
        </div>
        <Button variant="primary" onClick={() => setCreating((v) => !v)}>
          <Plus size={16} strokeWidth={1.5} />
          New cohort
        </Button>
      </header>

      {creating && (
        <form
          onSubmit={submit}
          className="grid items-end gap-3 rounded-xl bg-surface p-4 ring-1 ring-line ring-inset sm:grid-cols-[minmax(0,1fr)_180px_auto]"
        >
          <label className="grid min-w-0 gap-1 text-[13px] text-fg-2" htmlFor="cohort-name">
            Name
            <input
              id="cohort-name"
              autoFocus
              value={name}
              maxLength={120}
              onChange={(e) => setName(e.target.value)}
              placeholder="CS-601 Final projects"
              className="h-9 min-w-0 rounded-lg border border-line bg-bg px-3 text-fg placeholder:text-fg-3 focus:outline-2 focus:outline-bracket"
            />
          </label>
          <label className="grid gap-1 text-[13px] text-fg-2" htmlFor="cohort-deadline">
            Deadline
            <input
              id="cohort-deadline"
              type="date"
              value={deadline}
              onChange={(e) => setDeadline(e.target.value)}
              className="h-9 rounded-lg border border-line bg-bg px-3 text-fg focus:outline-2 focus:outline-bracket"
            />
          </label>
          <Button type="submit" variant="lime" disabled={!name.trim() || create.isPending}>
            Create
          </Button>
          <label className="flex items-start gap-2 text-[13px] sm:col-span-3">
            <input
              type="checkbox"
              checked={minors}
              onChange={(e) => setMinors(e.target.checked)}
              className="mt-0.5 accent-[var(--bracket)]"
            />
            <span>
              Some students may be under 18
              <span className="block text-xs text-fg-3">
                No AI reads their code or answers, until your college's counsel decides otherwise
              </span>
            </span>
          </label>
          {create.isError && (
            <p role="alert" className="text-fg sm:col-span-3">
              {create.error.message}
            </p>
          )}
        </form>
      )}

      {list.isPending && <p className="text-fg-3">Loading cohorts</p>}
      {list.isError && <p className="text-fg-2">{list.error.message}</p>}
      {list.data && !list.data.items.length && !creating && (
        <div className="rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
          <h2 className="text-lg font-medium">No cohorts yet</h2>
          <p className="mt-1 text-fg-2">Create one, then paste your class list to evaluate it.</p>
        </div>
      )}
      {!!list.data?.items.length && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {list.data.items.map((c) => (
            <ClassCard key={c.id} c={c} />
          ))}
        </div>
      )}
    </div>
  );
}
