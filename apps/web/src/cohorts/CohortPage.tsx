import {
  CATEGORY_LABELS,
  SCORE_CATEGORIES,
  type CohortRescoreView,
  type CohortRow,
  type CohortSummary,
  type ScoreCategory,
} from '@codelens/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Download, Flag, Plus, Trash2, Users } from 'lucide-react';
import { useDeferredValue, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth/useAuth';
import { BAND_LABEL, repoName, RUN_LABEL } from '../evaluations/stages';
import { Button, buttonClass } from '../ui/Button';
import { parseClassList } from './classList';

type CohortDetail = CohortSummary & { rescore: CohortRescoreView };

const SHORT: Record<ScoreCategory, string> = {
  runnability: 'Run',
  functionality: 'Func',
  architecture: 'Arch',
  security: 'Sec',
  engineering: 'Eng',
  understanding: 'Viva',
};
const VIVA_LABEL: Record<string, string> = {
  none: 'Not started',
  created: 'Link ready',
  open: 'In progress',
  submitted: 'Grading',
  graded: 'Graded',
  grading_failed: 'Grading failed',
};
const field =
  'h-9 min-w-0 rounded-lg border border-line bg-bg px-3 text-fg placeholder:text-fg-3 focus:outline-2 focus:outline-bracket';

function ScoreScale({ rows }: { rows: CohortRow[] }) {
  const placed: Array<{ level: number; total: number }> = [];
  const points = rows
    .filter((r) => r.total !== null && r.evaluationId)
    .sort((a, b) => a.total! - b.total!)
    .map((r) => {
      let level = 0;
      while (placed.some((p) => p.level === level && Math.abs(p.total - r.total!) < 3)) level++;
      placed.push({ level, total: r.total! });
      return { r, level };
    });
  return (
    <div className="relative mx-2 mt-4 h-44">
      {[
        [0, 'Needs work'],
        [50, 'Average'],
        [70, 'Good'],
        [85, 'Excellent'],
      ].map(([at, label]) => (
        <div
          key={label}
          className="absolute top-0 bottom-6 border-l border-dashed border-line"
          style={{ left: `${at}%` }}
        >
          <span className="absolute top-0 left-1.5 text-xs whitespace-nowrap text-fg-3 max-sm:hidden">
            {label}
          </span>
        </div>
      ))}
      <div className="absolute right-0 bottom-6 left-0 h-px bg-fg-3" />
      {[0, 50, 70, 85, 100].map((t) => (
        <span
          key={t}
          className="absolute bottom-0 -translate-x-1/2 font-mono text-xs text-fg-3"
          style={{ left: `${t}%` }}
        >
          {t}
        </span>
      ))}
      {points.map(({ r, level }) => (
        <Link
          key={r.submissionId}
          to={`/evaluations/${r.evaluationId}`}
          title={`${r.submitterName}: ${r.total!.toFixed(1)}`}
          aria-label={`Open ${r.submitterName}, ${r.total!.toFixed(1)}`}
          className="absolute -ml-1.5 size-3 rounded-full bg-earned transition-colors duration-150 hover:bg-lime hover:ring-[1.5px] hover:ring-bracket"
          style={{ left: `${r.total}%`, bottom: 34 + level * 18 }}
        />
      ))}
    </div>
  );
}

function AddStudents({ id, onDone }: { id: string; onDone: () => void }) {
  const client = useQueryClient();
  const [text, setText] = useState('');
  const parsed = useMemo(() => parseClassList(text), [text]);
  const add = useMutation({
    mutationFn: () =>
      api<{
        created: number;
        skipped: number;
        invalid: number;
        failed: number;
        results: Array<{ index: number; status: string; message?: string }>;
      }>(`/cohorts/${id}/submissions`, { method: 'POST', body: { rows: parsed.rows } }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['cohort', id] });
      void client.invalidateQueries({ queryKey: ['cohort-table', id] });
      void client.invalidateQueries({ queryKey: ['cohorts'] });
      void client.invalidateQueries({ queryKey: ['evaluations'] });
    },
  });
  const r = add.data;
  return (
    <section className="grid gap-3 rounded-xl bg-surface p-4 ring-1 ring-line ring-inset">
      <label className="grid gap-1 text-[13px] text-fg-2" htmlFor="class-list">
        Paste your class list: name, repository URL, student email or ID, branch
        <textarea
          id="class-list"
          rows={5}
          value={text}
          spellCheck={false}
          onChange={(e) => {
            setText(e.target.value);
            add.reset();
          }}
          placeholder={
            'Asha Rao, https://github.com/asha/shop, asha@college.edu\nBen Das, https://github.com/ben/library, roll-17'
          }
          className="resize-y rounded-lg border border-line bg-bg p-3 font-mono text-xs leading-5 text-fg placeholder:text-fg-3 focus:outline-2 focus:outline-bracket"
        />
      </label>
      {parsed.errors.length > 0 && (
        <p role="alert" className="text-[13px] text-fg">
          {parsed.errors.slice(0, 3).join('. ')}
        </p>
      )}
      {r && (
        <p role="status" className="text-[13px] text-fg-2">
          {r.created} added, {r.skipped} already here, {r.invalid} invalid
          {r.failed ? `, ${r.failed} could not be queued` : ''}
          {r.invalid
            ? `. Line ${(r.results.find((x) => x.status === 'invalid')?.index ?? 0) + 1}: ${
                r.results.find((x) => x.status === 'invalid')?.message ?? ''
              }`
            : ''}
        </p>
      )}
      {add.isError && (
        <p role="alert" className="text-[13px] text-fg">
          {add.error.message}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="lime"
          disabled={!parsed.rows.length || !!parsed.errors.length || add.isPending}
          onClick={() => add.mutate()}
        >
          {add.isPending
            ? 'Adding'
            : `Evaluate ${parsed.rows.length || ''} ${parsed.rows.length === 1 ? 'student' : 'students'}`}
        </Button>
        <Button onClick={onDone}>Close</Button>
      </div>
    </section>
  );
}

function RubricCard({ cohort }: { cohort: CohortDetail }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [weights, setWeights] = useState<Record<ScoreCategory, number>>(
    () =>
      Object.fromEntries(SCORE_CATEGORIES.map((c) => [c, cohort.rubric.weights[c] ?? 0])) as Record<
        ScoreCategory,
        number
      >,
  );
  const total = SCORE_CATEGORIES.reduce((s, c) => s + (weights[c] || 0), 0);
  const refresh = () => {
    setEditing(false);
    void client.invalidateQueries({ queryKey: ['cohort', cohort.id] });
    void client.invalidateQueries({ queryKey: ['cohort-table', cohort.id] });
  };
  const save = useMutation({
    mutationFn: () => api(`/cohorts/${cohort.id}/rubric`, { method: 'PUT', body: { weights } }),
    onSuccess: refresh,
  });
  const reset = useMutation({
    mutationFn: () => api(`/cohorts/${cohort.id}/rubric`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const job = cohort.rescore;
  const busy = job?.status === 'queued' || job?.status === 'running';
  return (
    <div className="min-w-0 rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="text-lg font-medium">Rubric</h2>
        <button
          type="button"
          disabled={busy}
          onClick={() => setEditing((v) => !v)}
          className="h-7 rounded-md px-2.5 text-[13px] font-medium ring-1 ring-line ring-inset hover:bg-raised disabled:opacity-40"
        >
          {editing ? 'Cancel' : 'Edit weights'}
        </button>
      </div>
      <p className="mb-2 text-fg-3">
        {cohort.rubric.custom
          ? `${cohort.rubric.name}, version ${cohort.rubric.version}`
          : 'CodeLens default'}
      </p>
      {SCORE_CATEGORIES.map((c) => {
        const w = cohort.rubric.weights[c] ?? 0;
        const sum = SCORE_CATEGORIES.reduce((s, x) => s + (cohort.rubric.weights[x] ?? 0), 0) || 1;
        return (
          <div
            key={c}
            className="grid min-h-7 grid-cols-[minmax(0,1fr)_88px_44px] items-center gap-2 text-[13px] text-fg-2"
          >
            <label htmlFor={`rubric-${c}`} className="truncate">
              {CATEGORY_LABELS[c]}
            </label>
            <span className="h-1 overflow-hidden rounded-sm bg-track">
              <i className="block h-full bg-earned" style={{ width: `${(w * 100) / sum}%` }} />
            </span>
            {editing ? (
              <input
                id={`rubric-${c}`}
                type="number"
                min={0}
                max={100}
                value={weights[c]}
                onChange={(e) =>
                  setWeights((x) => ({
                    ...x,
                    [c]: Math.min(100, Math.max(0, Number(e.target.value) || 0)),
                  }))
                }
                className="h-6 w-11 rounded border border-line bg-bg px-1 text-right font-mono text-xs text-fg"
              />
            ) : (
              <span className="text-right font-mono text-xs text-fg">{w}</span>
            )}
          </div>
        );
      })}
      {editing && (
        <div className="mt-3 grid gap-2">
          <p className="font-mono text-xs text-fg-3">Total {total}. Weights rescale to 100</p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="lime"
              disabled={total <= 0 || save.isPending}
              onClick={() => save.mutate()}
            >
              Save and re-score
            </Button>
            {cohort.rubric.custom && (
              <Button disabled={reset.isPending} onClick={() => reset.mutate()}>
                Use default
              </Button>
            )}
          </div>
        </div>
      )}
      {(save.error ?? reset.error) && (
        <p role="alert" className="mt-2 text-[13px] text-fg">
          {(save.error ?? reset.error)!.message}
        </p>
      )}
      {job && job.status !== 'completed' && (
        <p role="status" className="mt-3 font-mono text-xs text-fg-2">
          {busy
            ? `Re-scoring ${job.done} of ${job.total}`
            : `Re-score finished with ${job.failed} failed`}
        </p>
      )}
    </div>
  );
}

function SortHead({
  id,
  label,
  sort,
  dir,
  onSort,
  center,
}: {
  id: string;
  label: string;
  sort: string;
  dir: 'asc' | 'desc';
  onSort: (id: string) => void;
  center?: boolean;
}) {
  const on = sort === id;
  return (
    <th
      aria-sort={on ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={`border-b border-line py-3 text-xs font-normal whitespace-nowrap text-fg-3 ${
        center ? 'px-0.5 text-center' : 'px-3 text-left'
      }`}
    >
      <button
        type="button"
        onClick={() => onSort(id)}
        className={`inline-flex items-center gap-1 hover:text-fg ${on ? 'text-fg' : ''}`}
      >
        {label}
        {on && <span className="font-mono">{dir === 'asc' ? '↑' : '↓'}</span>}
      </button>
    </th>
  );
}

function Heat({ value }: { value: number | undefined }) {
  if (value === undefined)
    return (
      <span className="inline-flex h-7 w-10 items-center justify-center font-mono text-xs text-fg-3">
        –
      </span>
    );
  return (
    <span
      className={`inline-flex h-7 w-10 items-center justify-center rounded font-mono text-xs text-fg ${
        value < 50 ? 'ring-1 ring-fg ring-inset' : ''
      }`}
      style={{
        background: `color-mix(in srgb, var(--fg) ${Math.round(value * 0.3)}%, transparent)`,
      }}
    >
      {Math.round(value)}
    </span>
  );
}

type Member = { id: string; email: string; name: string | null; role: string };

/** Who can see this cohort. Evaluators only see cohorts they belong to. */
function Members({ id }: { id: string }) {
  const client = useQueryClient();
  const [email, setEmail] = useState('');
  const members = useQuery({
    queryKey: ['cohort-members', id],
    queryFn: () => api<{ items: Member[] }>(`/cohorts/${id}/members`),
  });
  const refresh = () => client.invalidateQueries({ queryKey: ['cohort-members', id] });
  const add = useMutation({
    mutationFn: () =>
      api(`/cohorts/${id}/members`, { method: 'POST', body: { email: email.trim() } }),
    onSuccess: () => {
      setEmail('');
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (userId: string) => api(`/cohorts/${id}/members/${userId}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const error = add.error ?? remove.error;

  return (
    <section className="grid gap-3 rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
      <div>
        <h2 className="text-lg font-medium">Members</h2>
        <p className="mt-1 text-[13px] text-fg-2">
          Evaluators see only the cohorts they belong to. Admins see every cohort. Add an evaluator
          by the email they sign in with; someone invited appears here after their first sign-in
        </p>
      </div>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (email.trim()) add.mutate();
        }}
      >
        <input
          type="email"
          aria-label="Evaluator email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="evaluator@college.edu"
          className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 text-fg placeholder:text-fg-3 focus:outline-2 focus:outline-bracket"
        />
        <Button type="submit" disabled={!email.trim() || add.isPending}>
          Add member
        </Button>
      </form>
      {error && (
        <p role="alert" className="text-[13px]">
          {error.message}
        </p>
      )}
      <ul>
        {members.data?.items.map((m) => (
          <li
            key={m.id}
            className="flex items-center justify-between gap-3 border-t border-line py-2"
          >
            <span className="min-w-0 truncate text-[13px]">
              {m.name ?? m.email}
              <span className="ml-2 font-mono text-xs text-fg-3">{m.role}</span>
            </span>
            <button
              type="button"
              disabled={remove.isPending}
              onClick={() => remove.mutate(m.id)}
              className="h-7 shrink-0 rounded-md px-2.5 text-[13px] font-medium ring-1 ring-line ring-inset hover:bg-raised"
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function CohortPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const me = useAuth();
  // Shared with the Members panel, so the button shows the count before it opens.
  const members = useQuery({
    queryKey: ['cohort-members', id],
    queryFn: () => api<{ items: Member[] }>(`/cohorts/${id}/members`),
  });
  const client = useQueryClient();
  const destroy = useMutation({
    mutationFn: () => api(`/cohorts/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['cohorts'] });
      navigate('/cohorts', { replace: true });
    },
  });
  const [search, setSearch] = useState('');
  const q = useDeferredValue(search.trim());
  const [run, setRun] = useState('');
  const [band, setBand] = useState('');
  const [sort, setSort] = useState('total');
  const [dir, setDir] = useState<'asc' | 'desc'>('desc');

  const cohort = useQuery({
    queryKey: ['cohort', id],
    queryFn: () => api<CohortDetail>(`/cohorts/${id}`),
    refetchInterval: (x) => {
      const s = x.state.data?.rescore?.status;
      return s === 'queued' || s === 'running' ? 1000 : false;
    },
  });
  const rescoring =
    cohort.data?.rescore?.status === 'queued' || cohort.data?.rescore?.status === 'running';

  const params = useMemo(() => {
    const p = new URLSearchParams({ sort, dir });
    if (q) p.set('q', q);
    if (run) p.set('run', run);
    if (band) p.set('band', band);
    return p.toString();
  }, [q, run, band, sort, dir]);
  const table = useQuery({
    queryKey: ['cohort-table', id, params],
    queryFn: () => api<{ rows: CohortRow[]; total: number }>(`/cohorts/${id}/table?${params}`),
    placeholderData: (previous) => previous,
    refetchInterval: (x) =>
      rescoring ||
      x.state.data?.rows.some((r) => r.status === 'queued' || r.status === 'running' || r.rerunning)
        ? 3000
        : false,
  });
  // The scale and ranks use the whole class, whatever the table is filtered to.
  const whole = useQuery({
    queryKey: ['cohort-table', id, 'all'],
    queryFn: () =>
      api<{ rows: CohortRow[]; total: number }>(`/cohorts/${id}/table?sort=total&dir=desc`),
    refetchInterval: rescoring ? 3000 : false,
  });
  const ranks = useMemo(() => {
    const m = new Map<string, number>();
    (whole.data?.rows ?? [])
      .filter((r) => r.total !== null)
      .forEach((r, i) => m.set(r.submissionId, i + 1));
    return m;
  }, [whole.data]);

  const onSort = (next: string) => {
    if (sort === next) setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSort(next);
      setDir(next === 'name' ? 'asc' : 'desc');
    }
  };

  if (cohort.isPending) return <p className="text-fg-3">Loading cohort</p>;
  if (cohort.isError)
    return (
      <div className="rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
        <h1 className="text-lg font-medium">Cohort not found</h1>
        <Link to="/cohorts" className={buttonClass('secondary', 'mt-3')}>
          Back to cohorts
        </Link>
      </div>
    );
  const c = cohort.data;
  const stats: Array<[string, string | number]> = [
    ['Students', c.stats.submissions],
    ['Median score', c.stats.median === null ? '–' : c.stats.median.toFixed(1)],
    ['Run automatically', `${c.stats.runsAutomatically} of ${c.stats.scored}`],
    ['Review first', c.stats.needsReview],
  ];
  const exportUrl = (format: string) => `/api/cohorts/${id}/export.csv?format=${format}&${params}`;

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <nav className="mb-2 flex gap-2 text-[13px] text-fg-3" aria-label="Breadcrumb">
            <Link to="/cohorts" className="hover:text-fg">
              Cohorts
            </Link>
            <span>/</span>
            <span className="truncate">{c.name}</span>
          </nav>
          <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em] break-words">
            {c.name}
          </h1>
          {c.deadline && (
            <p className="mt-1 text-fg-3">Due {new Date(c.deadline).toLocaleDateString()}</p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <a href={exportUrl('grades')} download className={buttonClass('secondary')}>
            <Download size={16} strokeWidth={1.5} />
            Export grades
          </a>
          <Button aria-expanded={showMembers} onClick={() => setShowMembers((v) => !v)}>
            <Users size={16} strokeWidth={1.5} />
            Members
            {members.data && (
              <span className="font-mono text-xs text-fg-3">{members.data.items.length}</span>
            )}
          </Button>
          <Button variant="primary" onClick={() => setAdding((v) => !v)}>
            <Plus size={16} strokeWidth={1.5} />
            Add students
          </Button>
          {me.data?.role === 'admin' && (
            <Button
              variant="danger"
              disabled={destroy.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    `Delete "${c.name}" with every submission, report and stored file in it? This cannot be undone.`,
                  )
                )
                  destroy.mutate();
              }}
            >
              <Trash2 size={16} strokeWidth={1.5} />
              {destroy.isPending ? 'Deleting' : 'Delete cohort'}
            </Button>
          )}
        </div>
      </header>
      {destroy.error && (
        <p role="alert" className="rounded-lg bg-invert px-4 py-3 text-on-invert">
          {destroy.error.message}
        </p>
      )}

      {adding && <AddStudents id={id} onDone={() => setAdding(false)} />}
      {showMembers && <Members id={id} />}

      <div className="grid grid-cols-2 rounded-xl ring-1 ring-line ring-inset md:grid-cols-4">
        {stats.map(([label, value], i) => (
          <div
            key={label}
            className={`min-w-0 border-line px-5 py-3 ${i ? 'md:border-l' : ''} ${
              i % 2 ? 'border-l' : ''
            } ${i > 1 ? 'border-t md:border-t-0' : ''}`}
          >
            <span className="block text-[13px] text-fg-2">{label}</span>
            <strong className="text-2xl leading-8 font-medium tabular-nums">{value}</strong>
          </div>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0 rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h2 className="text-lg font-medium">Class on the score scale</h2>
            <span className="text-fg-3">Select a point to open that report</span>
          </div>
          <ScoreScale rows={whole.data?.rows ?? []} />
        </div>
        <RubricCard key={`${c.rubric.name}-${c.rubric.version}`} cohort={c} />
      </div>

      <section className="grid gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 className="text-lg font-medium">Gradebook</h2>
          <span className="text-fg-3">Select a student to open the report</span>
        </div>
        <div className="min-w-0 overflow-hidden rounded-xl bg-surface ring-1 ring-line ring-inset">
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-3">
            <input
              id="gradebook-search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search students"
              aria-label="Search students"
              className={`${field} flex-[1_1_200px]`}
            />
            <select
              id="gradebook-run"
              aria-label="Status"
              value={run}
              onChange={(e) => setRun(e.target.value)}
              className={field}
            >
              <option value="">All statuses</option>
              <option value="running">Runs</option>
              <option value="partially_running">Partly runs</option>
              <option value="failed">Does not run</option>
              <option value="pending">In pipeline</option>
            </select>
            <select
              id="gradebook-band"
              aria-label="Band"
              value={band}
              onChange={(e) => setBand(e.target.value)}
              className={field}
            >
              <option value="">All bands</option>
              {Object.entries(BAND_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr>
                  <th className="border-b border-line px-3 py-3 pl-5 text-xs font-normal text-fg-3">
                    Rank
                  </th>
                  <SortHead id="name" label="Student" sort={sort} dir={dir} onSort={onSort} />
                  <SortHead id="total" label="Total" sort={sort} dir={dir} onSort={onSort} />
                  <th className="border-b border-line px-3 py-3 text-xs font-normal text-fg-3">
                    Band
                  </th>
                  {SCORE_CATEGORIES.map((x) => (
                    <SortHead
                      key={x}
                      id={x}
                      label={SHORT[x]}
                      sort={sort}
                      dir={dir}
                      onSort={onSort}
                      center
                    />
                  ))}
                  <SortHead id="flags" label="Flags" sort={sort} dir={dir} onSort={onSort} />
                  <SortHead id="viva" label="Viva status" sort={sort} dir={dir} onSort={onSort} />
                  <th className="border-b border-line" />
                </tr>
              </thead>
              <tbody>
                {table.data?.rows.map((r) => {
                  const open = () => r.evaluationId && navigate(`/evaluations/${r.evaluationId}`);
                  return (
                    <tr
                      key={r.submissionId}
                      tabIndex={r.evaluationId ? 0 : -1}
                      aria-label={`Open report for ${r.submitterName}`}
                      onClick={open}
                      onKeyDown={(e) => e.key === 'Enter' && open()}
                      className="cursor-pointer transition-colors duration-150 hover:bg-raised focus-visible:-outline-offset-2"
                    >
                      <td className="border-b border-line py-1.5 pr-3 pl-5 font-mono text-xs text-fg-3">
                        {ranks.get(r.submissionId) ?? '–'}
                      </td>
                      <td className="border-b border-line px-3 py-1.5">
                        <div className="whitespace-nowrap">{r.submitterName}</div>
                        <div className="font-mono text-xs whitespace-nowrap text-fg-3">
                          {repoName(r.repoUrl).replace(/^[^/]+\/[^/]+\//, '')}
                          {r.rerunning ? ' · re-running' : ''}
                          {r.customWeights ? ' · custom weights' : ''}
                        </div>
                      </td>
                      <td className="border-b border-line px-3 py-1.5 font-medium whitespace-nowrap tabular-nums">
                        {r.total !== null ? (
                          r.total.toFixed(1)
                        ) : (
                          <span className="font-normal text-fg-3 capitalize">
                            {r.status === 'failed' ? 'Stopped' : r.status}
                          </span>
                        )}
                      </td>
                      <td className="border-b border-line px-3 py-1.5 whitespace-nowrap">
                        <div>{r.band ? (BAND_LABEL[r.band] ?? r.band) : '–'}</div>
                        {r.runResult && (
                          <div className="text-xs text-fg-3">{RUN_LABEL[r.runResult]}</div>
                        )}
                      </td>
                      {SCORE_CATEGORIES.map((x) => (
                        <td key={x} className="border-b border-line px-0.5 py-1.5 text-center">
                          <Heat value={r.scores[x]} />
                        </td>
                      ))}
                      <td className="border-b border-line px-3 py-1.5">
                        {r.redFlags ? (
                          <span className="inline-flex items-center gap-1.5">
                            <Flag size={16} strokeWidth={1.5} aria-label="Red flags" />
                            {r.redFlags}
                          </span>
                        ) : (
                          <span className="text-fg-3">–</span>
                        )}
                      </td>
                      <td className="border-b border-line px-3 py-1.5 whitespace-nowrap text-fg-2">
                        {VIVA_LABEL[r.vivaStatus] ?? r.vivaStatus}
                      </td>
                      <td className="border-b border-line pr-4 text-fg-3">
                        <ChevronRight size={16} strokeWidth={1.5} />
                      </td>
                    </tr>
                  );
                })}
                {table.data && !table.data.rows.length && (
                  <tr>
                    <td colSpan={14} className="px-5 py-4 text-fg-2">
                      {q || run || band
                        ? 'No students match these filters'
                        : 'No students yet. Add your class list to start.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
