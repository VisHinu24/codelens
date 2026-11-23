import type { StageName, StageView } from '@codelens/shared';

export const STAGE_LABEL: Record<StageName, string> = {
  ingest: 'Ingest',
  static_analysis: 'Static analysis',
  setup: 'Install',
  runtime: 'Runtime',
  api_test: 'API tests',
  understanding: 'Understanding',
  quality_review: 'Quality review',
  viva: 'Viva questions',
  scoring: 'Scoring',
};

export const STATE_LABEL: Record<StageView['state'], string> = {
  pending: 'Waiting',
  running: 'Running',
  completed: 'Completed',
  skipped: 'Skipped',
  failed: 'Failed',
};

const TICK: Record<StageView['state'], string> = {
  pending: 'h-4 w-2 rounded-[2px] bg-track',
  running: 'h-4 w-2 rounded-[2px] bg-lime ring-1 ring-bracket',
  completed: 'h-4 w-2 rounded-[2px] bg-earned',
  skipped: 'h-4 w-2 rounded-[2px] ring-1 ring-inset ring-fg-3',
  failed: 'size-2 rotate-45 bg-invert',
};

/** The nine pipeline stages at a glance. State shows in shape as well as colour. */
export function StageStrip({ stages }: { stages: Array<Pick<StageView, 'name' | 'state'>> }) {
  const done = stages.filter((s) => s.state === 'completed').length;
  return (
    <span
      role="img"
      aria-label={`${done} of ${stages.length} stages completed`}
      className="inline-grid h-4 grid-cols-[repeat(9,8px)] items-center gap-[3px]"
    >
      {stages.map((s) => (
        <i
          key={s.name}
          title={`${STAGE_LABEL[s.name]}: ${STATE_LABEL[s.state]}`}
          className={`block ${TICK[s.state]}`}
        />
      ))}
    </span>
  );
}

export const RUN_LABEL = {
  running: 'Runs',
  partially_running: 'Partly runs',
  failed: 'Does not run',
} as const;

export const BAND_LABEL: Record<string, string> = {
  excellent: 'Excellent',
  good: 'Good',
  average: 'Average',
  needs_work: 'Needs work',
};

export function formatDuration(ms: number | null) {
  if (ms === null) return '–';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const shortCommit = (sha: string | null) => sha?.slice(0, 7) ?? null;
export const repoName = (url: string | null) => url?.replace(/^https:\/\//, '') ?? 'Zip upload';
