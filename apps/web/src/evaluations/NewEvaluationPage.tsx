import { BranchSchema, CommitShaSchema, MAX_ZIP_BYTES, SCORE_CATEGORIES } from '@codelens/shared';
import type { CohortSummary, ScoreCategory } from '@codelens/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, apiUpload, ApiError } from '../api';
import { Button } from '../ui/Button';
import {
  checkRepoUrl,
  defaultSubmitterName,
  defaultWeights,
  parseDotEnv,
  weightsChanged,
  weightTotal,
  type Weights,
} from './form';
import { RemoteEvaluations } from './RemoteEvaluations';

const CATEGORY_LABEL: Record<ScoreCategory, string> = {
  runnability: 'Runnability and setup',
  functionality: 'Functionality',
  architecture: 'Architecture and design',
  security: 'Security',
  engineering: 'Engineering practices',
  understanding: 'Understanding (viva)',
};

const fieldClass =
  'h-9 w-full min-w-0 rounded-lg border border-line bg-bg px-3 text-fg placeholder:text-fg-3 focus:outline-2 focus:outline-bracket';
const labelClass = 'grid min-w-0 gap-1 text-[13px] text-fg-2';

export function NewEvaluationPage() {
  const navigate = useNavigate();
  const client = useQueryClient();
  const [repoUrl, setRepoUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [branch, setBranch] = useState('');
  const [commit, setCommit] = useState('');
  const [name, setName] = useState('');
  // Held only in this component: never in a URL, the query cache or browser storage.
  const [envText, setEnvText] = useState('');
  const [weights, setWeights] = useState<Weights>(defaultWeights);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [envBlocked, setEnvBlocked] = useState(false);
  const [cohortId, setCohortId] = useState('');
  const cohorts = useQuery({
    queryKey: ['cohorts'],
    queryFn: () => api<{ items: CohortSummary[] }>('/cohorts'),
  });

  const total = weightTotal(weights);
  const custom = weightsChanged(weights);
  const vivaShare = total > 0 ? (Number(weights.understanding) || 0) / total : 0;

  async function submit(e: FormEvent, withoutEnv = false) {
    e.preventDefault();
    setError(null);

    let url: string | undefined;
    if (!file) {
      const checked = checkRepoUrl(repoUrl);
      if ('error' in checked) return setError(checked.error);
      url = checked.url;
      if (branch && !BranchSchema.safeParse(branch).success) return setError('Invalid branch name');
      if (commit && !CommitShaSchema.safeParse(commit).success) {
        return setError('Commit must be 7 to 40 hexadecimal characters');
      }
    } else if (file.size > MAX_ZIP_BYTES) {
      return setError('Zip must be 200 MB or smaller');
    }

    const parsed = withoutEnv ? { values: {}, errors: [] } : parseDotEnv(envText);
    if (parsed.errors.length) return setError(`.env: ${parsed.errors.join('. ')}`);
    if (custom && total <= 0) return setError('At least one weight must be positive');
    if (custom && vivaShare > 0.4) return setError('The viva can carry at most 40% of the total');

    const env = Object.keys(parsed.values).length ? parsed.values : undefined;
    const rubric = custom ? { weights } : undefined;
    const submitterName =
      name.trim() || defaultSubmitterName({ repoUrl: url, fileName: file?.name });

    setBusy(true);
    try {
      let created: { id: string };
      if (file) {
        const form = new FormData();
        form.set('submitterName', submitterName);
        if (cohortId) form.set('cohortId', cohortId);
        if (env) form.set('env', JSON.stringify(env));
        if (rubric) form.set('rubric', JSON.stringify(rubric));
        form.set('file', file);
        setProgress(0);
        created = await apiUpload<{ id: string }>('/evaluations', form, setProgress);
      } else {
        created = await api<{ id: string }>('/evaluations', {
          method: 'POST',
          body: {
            repoUrl: url,
            submitterName,
            ...(branch ? { branch } : {}),
            ...(commit ? { commitSha: commit } : {}),
            ...(env ? { env } : {}),
            ...(rubric ? { rubric } : {}),
            ...(cohortId ? { cohortId } : {}),
          },
        });
      }
      setEnvText('');
      void client.invalidateQueries({ queryKey: ['evaluations'] });
      navigate(`/evaluations/${created.id}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'env_unavailable') setEnvBlocked(true);
      setError(err instanceof Error ? err.message : 'Could not start the evaluation');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  return (
    <div className="grid max-w-[760px] grid-cols-[minmax(0,1fr)] gap-6">
      <header>
        <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em]">New evaluation</h1>
        <p className="mt-1 text-fg-2">
          Paste a public GitHub or GitLab repository. Nothing else is required
        </p>
      </header>

      <form className="grid gap-4" onSubmit={(e) => void submit(e)} noValidate>
        {file ? (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-surface p-4 ring-1 ring-line ring-inset">
            <div className="min-w-0">
              <div className="truncate">{file.name}</div>
              <div className="font-mono text-xs text-fg-3">
                {(file.size / 1024 / 1024).toFixed(1)} MB
              </div>
            </div>
            <div className="flex shrink-0 gap-2">
              <button
                type="button"
                aria-label="Remove zip"
                disabled={busy}
                onClick={() => setFile(null)}
                className="inline-flex size-9 items-center justify-center rounded-lg ring-1 ring-line ring-inset hover:bg-raised"
              >
                <X size={16} strokeWidth={1.5} />
              </button>
              <Button type="submit" variant="lime" disabled={busy}>
                {busy ? 'Starting' : 'Evaluate'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2 rounded-xl bg-surface p-2 ring-1 ring-line ring-inset focus-within:ring-[1.5px] focus-within:ring-bracket sm:flex-row">
            <input
              id="repo-url"
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              placeholder="https://github.com/owner/repo"
              aria-label="Repository URL"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              className="h-11 min-w-0 flex-1 bg-transparent px-3 font-mono outline-none placeholder:text-fg-3"
            />
            <Button type="submit" variant="lime" className="h-11 px-5" disabled={busy}>
              {busy ? 'Starting' : 'Evaluate'}
            </Button>
          </div>
        )}

        <label className={`${labelClass} sm:max-w-sm`} htmlFor="evaluation-cohort">
          Cohort
          <select
            id="evaluation-cohort"
            value={cohortId}
            onChange={(e) => setCohortId(e.target.value)}
            className={fieldClass}
            disabled={cohorts.isLoading}
          >
            <option value="">One-off evaluation (no cohort)</option>
            {cohorts.data?.items.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {cohorts.isError && (
            <span className="text-xs text-fg-3">
              Couldn't load cohorts. The evaluation will be one-off.
            </span>
          )}
          {cohorts.isSuccess && !cohorts.data.items.length && (
            <span className="text-xs text-fg-3">
              No cohorts yet. Create one under Cohorts to group submissions.
            </span>
          )}
        </label>

        {progress !== null && (
          <div>
            <div className="mb-1 flex justify-between text-[13px] text-fg-2">
              <span>{progress < 1 ? 'Uploading' : 'Checking the zip'}</span>
              <span className="font-mono text-xs">{Math.round(progress * 100)}%</span>
            </div>
            <div
              role="progressbar"
              aria-label="Upload progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(progress * 100)}
              className="h-1 overflow-hidden rounded-sm bg-track"
            >
              <div className="h-full bg-lime" style={{ width: `${progress * 100}%` }} />
            </div>
          </div>
        )}

        {error && (
          <div role="alert" className="rounded-lg bg-invert px-4 py-3 text-on-invert">
            <p>{error}</p>
            {envBlocked && (
              <button
                type="button"
                className="mt-1 font-medium underline underline-offset-2"
                onClick={(e) => {
                  setEnvBlocked(false);
                  void submit(e, true);
                }}
              >
                Evaluate without .env values
              </button>
            )}
          </div>
        )}

        {/* Not inside Options: a link only joins a cohort when one is picked here. */}
        {!!cohorts.data?.items.length && (
          <label className={labelClass} htmlFor="evaluation-cohort">
            Cohort
            <select
              id="evaluation-cohort"
              value={cohortId}
              onChange={(e) => setCohortId(e.target.value)}
              className={fieldClass}
            >
              <option value="">None (one-off evaluation)</option>
              {cohorts.data.items.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <span className="text-xs text-fg-3">
              {cohortId
                ? "Appears in this cohort's table and uses its rubric"
                : 'Not added to any cohort: only you and admins see it'}
            </span>
          </label>
        )}

        <details className="group rounded-xl bg-surface ring-1 ring-line ring-inset">
          <summary className="flex list-none items-center justify-between gap-2 px-4 py-3 font-medium [&::-webkit-details-marker]:hidden">
            <span>
              Options <span className="font-normal text-fg-3">name, branch, zip, .env, rubric</span>
            </span>
            <ChevronDown
              size={16}
              strokeWidth={1.5}
              className="text-fg-3 transition-transform duration-150 group-open:rotate-180"
            />
          </summary>
          <div className="grid gap-5 px-4 pt-1 pb-4">
            <label className={labelClass} htmlFor="submitter">
              Submitter name
              <input
                id="submitter"
                value={name}
                maxLength={200}
                onChange={(e) => setName(e.target.value)}
                placeholder={defaultSubmitterName({
                  repoUrl,
                  ...(file ? { fileName: file.name } : {}),
                })}
                className={fieldClass}
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className={labelClass} htmlFor="branch">
                Branch
                <input
                  id="branch"
                  value={branch}
                  disabled={!!file}
                  onChange={(e) => setBranch(e.target.value)}
                  placeholder="Default branch"
                  spellCheck={false}
                  className={`${fieldClass} font-mono disabled:opacity-40`}
                />
              </label>
              <label className={labelClass} htmlFor="commit">
                Commit
                <input
                  id="commit"
                  value={commit}
                  disabled={!!file}
                  onChange={(e) => setCommit(e.target.value)}
                  placeholder="Latest"
                  spellCheck={false}
                  className={`${fieldClass} font-mono disabled:opacity-40`}
                />
              </label>
            </div>

            <label className={labelClass} htmlFor="zip">
              Or upload a zip, up to 200 MB
              <input
                id="zip"
                type="file"
                accept=".zip"
                disabled={busy}
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  e.target.value = '';
                }}
                className={`${fieldClass} pt-1.5 file:mr-3 file:border-0 file:bg-transparent file:font-medium file:text-fg`}
              />
            </label>

            <label className={labelClass} htmlFor="env-values">
              .env values, encrypted and never shown again
              <textarea
                id="env-values"
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
                rows={4}
                spellCheck={false}
                autoComplete="off"
                placeholder={'JWT_SECRET=\nSTRIPE_SECRET_KEY='}
                className={`${fieldClass} h-auto resize-y py-2 font-mono text-xs leading-5`}
              />
            </label>

            <fieldset className="grid gap-2">
              <legend className="mb-1 text-[13px] text-fg-2">Rubric weights</legend>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {SCORE_CATEGORIES.map((c) => (
                  <label key={c} className={labelClass} htmlFor={`weight-${c}`}>
                    {CATEGORY_LABEL[c]}
                    <input
                      id={`weight-${c}`}
                      type="number"
                      min={0}
                      max={100}
                      value={weights[c]}
                      onChange={(e) =>
                        setWeights((w) => ({
                          ...w,
                          [c]: Math.min(100, Math.max(0, Number(e.target.value) || 0)),
                        }))
                      }
                      className={`${fieldClass} tabular-nums`}
                    />
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-fg-3">
                <span>
                  Total {total}
                  {total !== 100 ? '. Weights rescale to 100' : ''}
                </span>
                {custom && (
                  <button
                    type="button"
                    className="font-sans text-[13px] text-fg underline underline-offset-2"
                    onClick={() => setWeights(defaultWeights())}
                  >
                    Use default rubric
                  </button>
                )}
              </div>
            </fieldset>
          </div>
        </details>
      </form>

      {/* Removed from production builds. */}
      {import.meta.env.DEV && !file && <RemoteEvaluations repoUrl={repoUrl} />}
    </div>
  );
}
