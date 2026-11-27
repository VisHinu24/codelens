/**
 * The report itself. The evaluator's page and shared links both render this; what a viewer can
 * see was already decided by the server, so sections here only show what they were sent.
 */
import type {
  EvidenceRef,
  ReportCategory,
  ReportFinding,
  ReportSection,
  ReportView,
  SectionState,
} from '@codelens/shared';
import { Check, ChevronRight, Flag } from 'lucide-react';
import { lazy, Suspense, useCallback, useState, type ReactNode } from 'react';
import { formatDuration, repoName, shortCommit, STAGE_LABEL } from '../evaluations/stages';
import { EvidencePanel, type EvidenceTarget } from './EvidencePanel';

const Diagram = lazy(() => import('./Diagram').then((m) => ({ default: m.Diagram })));

const STATE_LABEL: Record<SectionState, string> = {
  completed: 'Completed',
  skipped: 'Skipped',
  failed: 'Failed',
  running: 'Running',
  pending: 'Waiting',
};

const card = 'min-w-0 rounded-xl bg-surface ring-1 ring-line ring-inset';
const tableHead = 'border-b border-line px-3 py-3 text-xs font-normal whitespace-nowrap text-fg-3';
const tableCell = 'border-b border-line px-3 py-2.5 align-middle';

function StateDot({ state }: { state: SectionState }) {
  if (state === 'failed') return <i className="block size-1.5 rotate-45 bg-fg" />;
  if (state === 'completed') return <i className="block size-1.5 rounded-full bg-fg" />;
  if (state === 'running') return <i className="block size-1.5 rounded-full bg-lime" />;
  return <i className="block size-1.5 rounded-full ring-1 ring-fg-3 ring-inset" />;
}

function Section<T>({
  id,
  title,
  note,
  section,
  empty,
  children,
}: {
  id: string;
  title: string;
  note?: string;
  section: ReportSection<T>;
  empty: string;
  children: (data: T) => ReactNode;
}) {
  const has = Array.isArray(section.data) ? section.data.length > 0 : section.data !== null;
  return (
    <section id={`section-${id}`} className="grid scroll-mt-16 gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="text-lg font-medium">
          {title} {note && <span className="text-sm font-normal text-fg-3">{note}</span>}
        </h2>
        <span className="inline-flex items-center gap-1.5 font-mono text-xs text-fg-3">
          <StateDot state={section.state} />
          {STATE_LABEL[section.state]}
        </span>
      </div>
      {section.reason && (
        <p className="rounded-lg bg-raised px-4 py-3 text-[13px] break-words whitespace-pre-wrap text-fg-2">
          {section.reason}
        </p>
      )}
      {has
        ? children(section.data as T)
        : !section.reason && <p className={`${card} px-5 py-4 text-fg-2`}>{empty}</p>}
    </section>
  );
}

function Cite({ item, open }: { item: EvidenceRef; open: (t: EvidenceTarget) => void }) {
  const cls =
    'inline-flex h-6 max-w-full items-center truncate rounded bg-raised px-2 font-mono text-xs';
  if (!item.id) return <span className={`${cls} text-fg-2`}>{item.label}</span>;
  const evidenceId = item.id;
  return (
    <button
      type="button"
      title="Open evidence"
      onClick={() => open({ evidenceId })}
      className={`${cls} text-fg transition-colors duration-150 hover:bg-lime hover:text-on-lime`}
    >
      {item.label}
    </button>
  );
}

function Ledger({
  categories,
  total,
  findings,
  open,
}: {
  categories: ReportCategory[];
  total: number;
  findings: Map<string, ReportFinding>;
  open: (t: EvidenceTarget) => void;
}) {
  const included = categories.filter((c) => c.included);
  const lowest = [...included].sort((a, b) => a.effectiveRaw - b.effectiveRaw)[0]?.category ?? null;
  const [selected, setSelected] = useState<string | null>(lowest);
  return (
    <div className={`${card} p-5`}>
      <div
        role="img"
        aria-label={`${total.toFixed(1)} of 100 points earned`}
        className="mb-2 flex h-7 gap-px overflow-hidden rounded-md bg-track"
      >
        {included.map((c) => (
          <i
            key={c.category}
            title={`${c.label}: ${c.weighted.toFixed(1)}`}
            style={{ width: `${c.weighted}%` }}
            className={`block transition-colors duration-150 ${
              c.category === selected ? 'bg-lime ring-1 ring-bracket ring-inset' : 'bg-earned/60'
            }`}
          />
        ))}
      </div>
      <div className="mb-3 flex justify-between font-mono text-xs text-fg-3">
        <span>0</span>
        <span>{total.toFixed(1)} earned</span>
        <span>100</span>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_44px_56px_16px] gap-2 px-2 pb-1 text-xs text-fg-3 sm:grid-cols-[minmax(0,1fr)_64px_64px_72px_20px] sm:gap-3">
        <span>Category</span>
        <span className="text-right">Score</span>
        <span className="hidden text-right sm:block">Weight</span>
        <span className="text-right">Points</span>
        <span />
      </div>
      {categories.map((c) => {
        const isOpen = c.category === selected;
        return (
          <div key={c.category}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => setSelected(isOpen ? null : c.category)}
              className={`grid min-h-10 w-full grid-cols-[minmax(0,1fr)_44px_56px_16px] items-center gap-2 rounded-lg px-2 py-1 text-left tabular-nums transition-colors duration-150 hover:bg-raised sm:grid-cols-[minmax(0,1fr)_64px_64px_72px_20px] sm:gap-3 ${
                isOpen ? 'bg-raised' : ''
              }`}
            >
              <span>
                {c.label}
                {c.adjusted && <span className="ml-2 text-xs text-fg-3">adjusted</span>}
              </span>
              <span className="text-right">{c.included ? c.effectiveRaw.toFixed(1) : '–'}</span>
              <span className="hidden text-right text-fg-3 sm:block">
                {c.included ? c.weight.toFixed(1) : 'excluded'}
              </span>
              <span className="text-right">{c.included ? c.weighted.toFixed(1) : '–'}</span>
              <ChevronRight
                size={16}
                strokeWidth={1.5}
                className={`justify-self-end text-fg-3 transition-transform duration-150 ${
                  isOpen ? 'rotate-90' : ''
                }`}
              />
            </button>
            {isOpen && (
              <div className="grid gap-3 px-2 pt-3 pb-4 text-fg-2">
                {c.reason && <p>{c.reason}</p>}
                {c.gate && <p className="font-medium text-fg">{c.gate}</p>}
                {c.formula && <p>{c.formula}</p>}
                {c.adjusted && (
                  <p>
                    Computed {c.raw.toFixed(1)}, set to {c.effectiveRaw.toFixed(1)} by the evaluator
                    {c.overrideNote ? `: ${c.overrideNote}` : ''}
                  </p>
                )}
                {(c.parts.length > 0 || c.deductions.length > 0) && (
                  <div className="grid gap-1">
                    {c.parts.map((p) => (
                      <div
                        key={p.label}
                        className="grid grid-cols-[minmax(0,1fr)_72px] gap-3"
                        title={p.detail}
                      >
                        <span>
                          {p.label}
                          {p.detail && <span className="text-fg-3"> · {p.detail}</span>}
                        </span>
                        <span className="text-right font-mono text-xs leading-5">
                          {Math.round(p.points * 10) / 10}/{p.max}
                        </span>
                      </div>
                    ))}
                    {c.deductions.map((d) => (
                      <div key={d.label} className="grid grid-cols-[minmax(0,1fr)_72px] gap-3">
                        <span>
                          {d.label}
                          {d.detail && <span className="text-fg-3"> · {d.detail}</span>}
                        </span>
                        <span className="text-right font-mono text-xs leading-5">−{d.points}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap gap-1">
                  {c.findingIds
                    .flatMap((id) => findings.get(id)?.evidence.slice(0, 1) ?? [])
                    .slice(0, 6)
                    .map((ref, i) => (
                      <Cite key={`${ref.label}-${i}`} item={ref} open={open} />
                    ))}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

const SEV_CLASS: Record<string, string> = {
  critical: 'bg-invert text-on-invert',
  high: 'text-fg ring-[1.5px] ring-fg ring-inset',
  medium: 'text-fg-2 ring-1 ring-fg-3 ring-inset',
  low: 'bg-raised text-fg-3',
  info: 'text-fg-3 ring-1 ring-line ring-inset',
};

function FindingRow({ f, open }: { f: ReportFinding; open: (t: EvidenceTarget) => void }) {
  return (
    <div className="grid grid-cols-[64px_minmax(0,1fr)] gap-3 border-b border-line px-5 py-3 last:border-b-0 md:grid-cols-[64px_minmax(0,1fr)_auto]">
      <span
        className={`inline-flex h-5 w-16 items-center justify-center rounded text-xs capitalize ${SEV_CLASS[f.severity]}`}
      >
        {f.severity}
      </span>
      <div className="min-w-0">
        <h3 className="font-medium break-words">{f.title}</h3>
        {f.detail && <p className="mt-0.5 break-words text-fg-2">{f.detail}</p>}
      </div>
      <div className="col-start-2 flex max-w-full flex-wrap gap-1 md:col-start-auto md:max-w-72 md:justify-end">
        <span
          className={`inline-flex h-5 items-center rounded px-1.5 font-mono text-xs ${
            f.source === 'ai' ? 'bg-raised text-fg' : 'text-fg-2 ring-1 ring-line ring-inset'
          }`}
        >
          {f.source === 'ai' ? 'AI' : 'Deterministic'}
        </span>
        {f.evidence.slice(0, 3).map((ref, i) => (
          <Cite key={`${ref.label}-${i}`} item={ref} open={open} />
        ))}
      </div>
    </div>
  );
}

const SEV_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const ISSUE_PAGE = 10;
const ISSUE_MIN = 5;

/** Most severe first. Opens on the critical issues (at least ISSUE_MIN rows), then pages by ISSUE_PAGE. */
function IssueList({
  findings,
  open,
}: {
  findings: ReportFinding[];
  open: (t: EvidenceTarget) => void;
}) {
  const sorted = [...findings].sort(
    (a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9),
  );
  const counts = sorted.reduce<Record<string, number>>((acc, f) => {
    acc[f.severity] = (acc[f.severity] ?? 0) + 1;
    return acc;
  }, {});
  const initial = Math.min(sorted.length, Math.max(counts.critical ?? 0, ISSUE_MIN));
  const [shown, setShown] = useState(initial);
  const visible = sorted.slice(0, shown);
  const rest = sorted.length - shown;
  return (
    <div className="grid gap-3">
      <p className="text-[13px] text-fg-3">
        {Object.keys(SEV_RANK)
          .filter((k) => counts[k])
          .map((k) => `${counts[k]} ${k}`)
          .join(' · ')}
      </p>
      <div className={`${card} overflow-hidden`}>
        {visible.map((f) => (
          <FindingRow key={f.id} f={f} open={open} />
        ))}
      </div>
      {(rest > 0 || shown > initial) && (
        <div className="flex flex-wrap items-center gap-3 text-[13px]">
          {rest > 0 && (
            <button
              type="button"
              onClick={() => setShown((n) => n + ISSUE_PAGE)}
              className="h-8 rounded-lg px-3 ring-1 ring-line ring-inset hover:bg-raised"
            >
              Load {Math.min(ISSUE_PAGE, rest)} more
            </button>
          )}
          {shown > initial && (
            <button
              type="button"
              onClick={() => setShown(initial)}
              className="h-8 rounded-lg px-3 text-fg-2 hover:bg-raised"
            >
              Show fewer
            </button>
          )}
          <span className="text-fg-3">
            Showing {Math.min(shown, sorted.length)} of {sorted.length}
          </span>
        </div>
      )}
    </div>
  );
}

const Row = ({ label, value }: { label: ReactNode; value: ReactNode }) => (
  <div className="flex justify-between gap-4 border-b border-line py-2 last:border-b-0">
    <span className="text-fg-2">{label}</span>
    <span className="min-w-0 text-right break-words">{value}</span>
  </div>
);

const StatusText = ({ status }: { status: string }) => {
  const label = status.replace(/_/g, ' ');
  const good = status === 'passed' || status === 'worked';
  const bad = status === 'failed';
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap capitalize">
      <StateDot state={good ? 'completed' : bad ? 'failed' : 'skipped'} />
      {label}
    </span>
  );
};

const TIERS = ['Verified', 'Verified (mocked services)', 'Verified in harness', 'Not executed'];

export function ReportBody({ report, actions }: { report: ReportView; actions?: ReactNode }) {
  const [target, setTarget] = useState<EvidenceTarget | null>(null);
  const close = useCallback(() => setTarget(null), []);
  const { header: h, verdict: v, sections: s } = report;
  const canOpen = report.audience === 'evaluator';
  const commit = shortCommit(h.commitSha);
  const lime = v.total !== null && v.runResult !== 'failed';
  const allFindings = new Map(
    [...(s.issues.data ?? []), ...(s.quality.data?.findings ?? [])].map((f) => [f.id, f]),
  );
  const done = report.stages.filter((x) => x.state === 'completed').length;
  const active = h.status === 'queued' || h.status === 'running';

  const nav: Array<[string, string, SectionState]> = [
    ['scores', 'Scores', s.scores.state],
    ['run', 'Run status', s.run.state],
    ['architecture', 'Architecture', s.architecture.state],
    ['features', 'Features', s.features.state],
    ['api', 'API results', s.api.state],
    ['issues', 'Issues', s.issues.state],
    ['quality', 'Code quality', s.quality.state],
    ['viva', 'Viva', s.viva.state],
  ];

  return (
    // A container, so the verdict lays out by the report's own width, not the window's (the
    // sidebar takes ~240px, and shared links show the report without it).
    <div className="@container grid grid-cols-[minmax(0,1fr)] gap-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em] break-words">
            {h.submitterName}
          </h1>
          <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 font-mono text-xs text-fg-3">
            <span className="break-all">{repoName(h.repoUrl)}</span>
            {commit && <span>{commit}</span>}
            {h.branch && <span>{h.branch}</span>}
            {h.durationMs !== null && <span>{formatDuration(h.durationMs)}</span>}
            {h.rerunOf && <span>re-run</span>}
          </p>
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </header>

      <section className="grid overflow-hidden rounded-2xl bg-surface ring-1 ring-line ring-inset @2xl:grid-cols-[minmax(0,1fr)_280px]">
        <div className="flex min-w-0 flex-col justify-center gap-3 p-6">
          <h2 className="text-[34px] leading-[38px] font-medium tracking-[-0.025em] break-words @3xl:text-[44px] @3xl:leading-[48px]">
            {v.headline}
          </h2>
          <p className="max-w-[62ch] text-[15px] leading-[22px] break-words text-fg-2">
            {v.summary}
          </p>
          {v.adjusted && <p className="text-[13px] text-fg-3">Adjusted by evaluator</p>}
        </div>
        <div
          className={`flex flex-row items-end justify-between gap-6 px-6 py-5 @2xl:min-h-44 @2xl:flex-col @2xl:items-stretch ${
            lime ? 'bg-lime text-on-lime' : 'bg-raised text-fg'
          }`}
        >
          <span className="text-[13px]">Score of 100</span>
          <strong className="text-[52px] leading-[52px] font-medium tracking-[-0.04em] tabular-nums @2xl:text-[68px] @2xl:leading-[64px]">
            {v.total !== null ? v.total.toFixed(1) : '–'}
          </strong>
          <small className="font-mono text-xs">{v.tierLabel ?? `${done} of 9 stages`}</small>
        </div>
      </section>

      {v.redFlags.map((f) => {
        const ref = allFindings.get(f.findingId)?.evidence[0];
        return (
          <div
            key={f.findingId}
            className="flex flex-wrap items-center gap-3 rounded-xl bg-invert px-4 py-3 text-on-invert"
          >
            <Flag size={16} strokeWidth={1.5} />
            <span className="font-medium">
              {f.kind === 'committed_secret' ? 'Committed secret' : 'Auth bypass'}: {f.title}
            </span>
            {ref?.id && (
              <button
                type="button"
                onClick={() => setTarget({ evidenceId: ref.id! })}
                className="ml-auto inline-flex h-6 max-w-full items-center truncate rounded px-2 font-mono text-xs ring-1 ring-current ring-inset"
              >
                {ref.label}
              </button>
            )}
          </div>
        );
      })}

      {active && (
        <section className="grid gap-3">
          <h2 className="text-lg font-medium">Pipeline</h2>
          <ol className={`${card} grid gap-0.5 p-3`}>
            {report.stages.map((x) => (
              <li
                key={x.name}
                className={`grid h-9 grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-2 rounded-lg px-2 ${
                  x.state === 'running'
                    ? 'bg-lime text-on-lime'
                    : x.state === 'completed'
                      ? 'text-fg-2'
                      : 'text-fg-3'
                }`}
              >
                {x.state === 'completed' ? (
                  <Check size={16} strokeWidth={1.5} />
                ) : (
                  <span className="ml-[5px]">
                    <StateDot state={x.state} />
                  </span>
                )}
                <span>{STAGE_LABEL[x.name]}</span>
                <span className="font-mono text-xs">{STATE_LABEL[x.state]}</span>
              </li>
            ))}
          </ol>
        </section>
      )}

      <nav
        aria-label="Report sections"
        className="sticky top-[calc(53px+env(safe-area-inset-top))] z-10 flex gap-1 overflow-x-auto border-b border-line bg-bg py-2 [scrollbar-width:none] md:top-0"
      >
        {nav.map(([id, label, state]) => (
          <a
            key={id}
            href={`#section-${id}`}
            className="flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px] whitespace-nowrap text-fg-2 hover:bg-surface hover:text-fg"
          >
            <StateDot state={state} />
            {label}
          </a>
        ))}
      </nav>

      <Section id="scores" title="Scores" section={s.scores} empty="Not scored yet.">
        {(d) => (
          <Ledger
            categories={d.categories}
            total={d.total}
            findings={allFindings}
            open={setTarget}
          />
        )}
      </Section>

      <Section id="run" title="Run status" section={s.run} empty="The project hasn't run yet.">
        {(d) => (
          <div className={`grid gap-4 ${d.env.length ? 'lg:grid-cols-2' : ''}`}>
            <div className={`${card} p-5`}>
              <h3 className="font-medium">Fallback tier</h3>
              <div className="my-3 grid grid-cols-2 gap-1 md:grid-cols-4">
                {TIERS.map((t, i) => (
                  <div
                    key={t}
                    aria-current={d.tier === i + 1}
                    className={`min-h-14 rounded-lg p-2 text-xs ${
                      d.tier === i + 1 ? 'bg-lime text-on-lime' : 'bg-raised text-fg-3'
                    }`}
                  >
                    <b className="block font-medium">Tier {i + 1}</b>
                    {t}
                  </div>
                ))}
              </div>
              {d.install && (
                <Row
                  label="Install"
                  value={`${d.install.installed} of ${d.install.packages} packages${
                    d.install.node ? ` · Node ${d.install.node}` : ''
                  }`}
                />
              )}
              {d.backend && <Row label="Backend" value={d.backend.ok ? 'Healthy' : 'Not up'} />}
              {d.frontend && (
                <Row
                  label="Frontend"
                  value={d.frontend.ok ? `Serves HTML (${d.frontend.mode})` : 'Not up'}
                />
              )}
              {d.causes.map((c, i) => (
                <Row key={i} label={`Cause (${c.part})`} value={c.detail} />
              ))}
              {d.mocks.length > 0 && (
                <>
                  <h3 className="mt-4 mb-1 font-medium">Mocked services</h3>
                  {d.mocks.map((m, i) => (
                    <Row
                      key={i}
                      label={
                        <>
                          {m.service}
                          {m.method && (
                            <span className="ml-2 font-mono text-xs text-fg-3">
                              {m.method} {m.host}
                              {m.path}
                            </span>
                          )}
                        </>
                      }
                      value={<span className="font-mono text-xs">{m.count} calls</span>}
                    />
                  ))}
                </>
              )}
            </div>
            {d.env.length > 0 && (
              <div className={`${card} p-5`}>
                <h3 className="mb-2 font-medium">Environment values</h3>
                {d.env.map((x) => (
                  <Row
                    key={x.key}
                    label={<span className="font-mono text-xs">{x.key}</span>}
                    value={
                      <span className="font-mono text-xs break-all">
                        {x.origin === 'evaluator' ? 'Supplied by you' : (x.value ?? x.type)}
                        <span className="ml-2 text-fg-3">{x.origin}</span>
                      </span>
                    }
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </Section>

      <Section
        id="architecture"
        title="Architecture"
        section={s.architecture}
        empty="Not available yet."
      >
        {(d) => (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <div className={`${card} grid content-start gap-4 p-5`}>
              {d.summary.length > 0 && (
                <div className="grid gap-2">
                  <span className="w-fit rounded bg-raised px-1.5 font-mono text-xs">AI</span>
                  {d.summary.map((c, i) => (
                    <p key={i} className="text-fg-2">
                      {c.statement}
                      {c.refs[0] && (
                        <span className="ml-2 font-mono text-xs text-fg-3">{c.refs[0]}</span>
                      )}
                    </p>
                  ))}
                </div>
              )}
              {d.summaryNote && <p className="text-[13px] text-fg-3">{d.summaryNote}</p>}
              {d.diagrams.architecture && (
                <Suspense fallback={<p className="text-[13px] text-fg-3">Drawing diagram</p>}>
                  <Diagram source={d.diagrams.architecture} label="Architecture diagram" />
                </Suspense>
              )}
              {d.observations.length > 0 && (
                <ul className="grid gap-1 text-fg-2">
                  {d.observations.map((o) => (
                    <li key={o}>{o}</li>
                  ))}
                </ul>
              )}
            </div>
            <div className={`${card} grid content-start gap-4 p-5`}>
              <div>
                {d.frontend && <Row label="Frontend" value={d.frontend} />}
                {d.backend && <Row label="Backend" value={d.backend} />}
                <Row label="Source files" value={d.sourceFiles} />
                {d.layers.map((l) => (
                  <Row key={`${l.side}-${l.label}`} label={l.label} value={`${l.files} files`} />
                ))}
              </div>
              {d.diagrams.er && (
                <div className="grid gap-2">
                  <h3 className="font-medium">Data model</h3>
                  <Suspense fallback={<p className="text-[13px] text-fg-3">Drawing diagram</p>}>
                    <Diagram source={d.diagrams.er} label="Data model diagram" />
                  </Suspense>
                </div>
              )}
            </div>
          </div>
        )}
      </Section>

      <Section id="features" title="Feature map" section={s.features} empty="No features found.">
        {(d) => (
          <div className={`${card} overflow-x-auto`}>
            <table className="w-full border-collapse text-left">
              <thead>
                <tr>
                  {['Feature', 'Page', 'Routes', 'Models', 'Status'].map((x) => (
                    <th key={x} className={tableHead}>
                      {x}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {d.map((f) => (
                  <tr key={f.name}>
                    <td className={tableCell}>{f.name}</td>
                    <td className={`${tableCell} font-mono text-xs text-fg-2`}>{f.page ?? '–'}</td>
                    <td className={`${tableCell} font-mono text-xs text-fg-2`}>
                      {f.routes
                        .slice(0, 2)
                        .map((r) => `${r.method} ${r.path}`)
                        .join(', ') || '–'}
                      {f.routes.length > 2 ? ` +${f.routes.length - 2}` : ''}
                    </td>
                    <td className={`${tableCell} text-fg-2`}>{f.models.join(', ') || '–'}</td>
                    <td className={tableCell}>
                      <StatusText status={f.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section id="api" title="API results" section={s.api} empty="No routes were called.">
        {(d) => (
          <div className={`${card} overflow-x-auto`}>
            <table className="w-full border-collapse text-left">
              <thead>
                <tr>
                  <th className={tableHead}>Route</th>
                  <th className={tableHead}>Result</th>
                  <th className={`${tableHead} text-right`}>Latency</th>
                  {canOpen && <th className={tableHead}>Requests</th>}
                </tr>
              </thead>
              <tbody>
                {d.map((r) => (
                  <tr key={`${r.method} ${r.path}`}>
                    <td className={`${tableCell} font-mono text-xs whitespace-nowrap`}>
                      <span className="inline-block w-14 font-medium">{r.method}</span>
                      {r.path}
                    </td>
                    <td className={tableCell}>
                      <StatusText status={r.status} />
                      {r.detail && <div className="mt-0.5 text-xs text-fg-3">{r.detail}</div>}
                    </td>
                    <td className={`${tableCell} text-right font-mono text-xs tabular-nums`}>
                      {r.latencyMs === null ? '–' : `${r.latencyMs} ms`}
                    </td>
                    {canOpen && (
                      <td className={tableCell}>
                        <div className="flex flex-wrap gap-1">
                          {r.traces.map((t) => (
                            <button
                              key={t.index}
                              type="button"
                              title="Open request and response"
                              onClick={() => setTarget({ trace: t.index })}
                              className="inline-flex h-6 items-center rounded bg-raised px-2 font-mono text-xs whitespace-nowrap transition-colors duration-150 hover:bg-lime hover:text-on-lime"
                            >
                              {t.kind.replace(/_/g, ' ')} {t.status ?? '–'}
                            </button>
                          ))}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section id="issues" title="Issues by severity" section={s.issues} empty="No issues found.">
        {(d) => <IssueList findings={d} open={setTarget} />}
      </Section>

      <Section
        id="quality"
        title="Code quality"
        note="not scored"
        section={s.quality}
        empty="Not available yet."
      >
        {(d) => (
          <div className="grid gap-4">
            <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              <div className={`${card} p-5`}>
                {d.metrics.slice(0, 8).map((m) => (
                  <Row
                    key={m.label}
                    label={m.label}
                    value={
                      <span className="font-mono text-xs tabular-nums">
                        {Math.round(m.value * 100) / 100}
                      </span>
                    }
                  />
                ))}
                {!d.metrics.length && <p className="text-fg-2">No metrics recorded.</p>}
              </div>
              {d.similarity && (
                <div className={`${card} p-5`}>
                  <h3 className="mb-2 font-medium">Similarity signals</h3>
                  <p className="mb-2 text-[13px] text-fg-3">Information only, never a verdict</p>
                  {d.similarity.matches.map((m) => (
                    <Row key={m.name} label={m.name} value={`${Math.round(m.similarity * 100)}%`} />
                  ))}
                  {d.similarity.note && <p className="text-fg-2">{d.similarity.note}</p>}
                </div>
              )}
            </div>
            {d.reviewNote && <p className="text-[13px] text-fg-3">{d.reviewNote}</p>}
            {d.findings.length > 0 && (
              <div className={`${card} overflow-hidden`}>
                {d.findings.map((f) => (
                  <FindingRow key={f.id} f={f} open={setTarget} />
                ))}
              </div>
            )}
          </div>
        )}
      </Section>

      <Section id="viva" title="Viva" section={s.viva} empty="No viva questions yet.">
        {(d) =>
          d.questions.length ? (
            <div className={`${card} overflow-hidden`}>
              <p className="border-b border-line px-5 py-3 text-fg-2">
                {d.percent !== null
                  ? `Score ${d.percent.toFixed(1)} of 100`
                  : d.status
                    ? `Session ${d.status.replace(/_/g, ' ')}, ${d.answered ?? 0} of ${d.questionCount} answered`
                    : 'No live session yet. Open the viva to create a student link.'}
              </p>
              {d.questions.map((q) => (
                <details key={q.id} className="group border-b border-line last:border-b-0">
                  <summary className="grid list-none grid-cols-[24px_minmax(0,1fr)_56px] items-start gap-3 px-5 py-3 hover:bg-raised [&::-webkit-details-marker]:hidden">
                    <span className="font-mono text-xs leading-5 text-fg-3">{q.position}</span>
                    <span>
                      <span className="block">{q.question}</span>
                      <span className="font-mono text-xs text-fg-3">
                        {q.kind.replace('_', ' ')} · {q.difficulty}
                      </span>
                    </span>
                    <span className="text-right font-mono text-xs leading-5">
                      {q.grade === null ? '–' : `${(q.grade * 10).toFixed(1)}/10`}
                      {q.overridden ? '*' : ''}
                    </span>
                  </summary>
                  <div className="grid gap-3 px-5 pb-4 md:grid-cols-2">
                    <div className="rounded-lg bg-raised p-3">
                      <h4 className="mb-1 text-[13px] text-fg-2">Student answer</h4>
                      <p className="break-words whitespace-pre-wrap">
                        {q.studentAnswer?.trim() || 'Not answered'}
                      </p>
                    </div>
                    <div className="rounded-lg bg-raised p-3">
                      <h4 className="mb-1 text-[13px] text-fg-2">Expected answer</h4>
                      <p className="break-words whitespace-pre-wrap">{q.expectedAnswer}</p>
                    </div>
                    {q.feedback && <p className="text-fg-2 md:col-span-2">{q.feedback}</p>}
                  </div>
                </details>
              ))}
            </div>
          ) : (
            <p className={`${card} px-5 py-4 text-fg-2`}>
              {d.percent !== null
                ? `Viva score ${d.percent.toFixed(1)} of 100. Questions and answers stay with the evaluator.`
                : 'No viva score yet.'}
            </p>
          )
        }
      </Section>

      {target && <EvidencePanel evaluationId={report.id} target={target} onClose={close} />}
    </div>
  );
}
