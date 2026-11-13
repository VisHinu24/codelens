/**
 * The evaluator's score page: total and band, red flags, each category's raw metrics, formula
 * and evidence, weights to edit (re-scores without re-running), and per-category overrides
 * with a mandatory note. A basic page until the report UI (Phase 14).
 */
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';

type Part = { label: string; points: number; max: number; detail: string };
type Evidence =
  | { kind: 'finding'; findingId: string; title: string; severity: string }
  | { kind: 'artefact'; key: string; label: string }
  | { kind: 'viva'; sessionId: string; label: string };
type Details = {
  metrics: Record<string, string | number | boolean | null>;
  parts: Part[];
  deductions: Array<{ label: string; points: number; detail: string }>;
  formula: string;
  gate: string | null;
  reason: string | null;
  evidence: Evidence[];
};
type Category = {
  category: string;
  label: string;
  raw: number;
  effectiveRaw: number;
  applicable: boolean;
  included: boolean;
  source: 'deterministic' | 'ai' | 'evaluator';
  weight: number;
  weighted: number;
  override: { raw: number; note: string | null; at: string | null } | null;
  details: Details;
};
type Score = {
  scored: boolean;
  total: number | null;
  band: string | null;
  bandLabel: string | null;
  redFlags: Array<{ kind: string; title: string; findingId: string }>;
  deterministicShare: number | null;
  excluded: Array<{ category: string; reason: string }>;
  rubric: {
    name: string;
    version: number;
    custom: boolean;
    weights: Record<string, number>;
    thresholds: { excellent: number; good: number; average: number };
    defaults: Record<string, number>;
  };
  categories: Category[];
  codeQuality: { scored: false; findings: Record<string, number> };
  audit: Array<{
    id: string;
    action: string;
    target: string | null;
    note: string | null;
    after: unknown;
    at: string;
  }>;
};

const SOURCE_LABEL = { deterministic: 'From the run', ai: 'AI-graded', evaluator: 'Evaluator' };
const ACTION_LABEL: Record<string, string> = {
  'score.override': 'Override',
  'score.override_removed': 'Override removed',
  'score.rubric_changed': 'Weights changed',
  'score.rubric_reset': 'Weights reset',
};
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export function EvaluatorScore({ id }: { id: string }) {
  const [score, setScore] = useState<Score | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [weights, setWeights] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);

  const apply = (s: Score) => {
    setScore(s);
    setWeights(s.rubric.weights);
  };
  const load = useCallback(async () => {
    try {
      apply(await api<Score>(`/evaluations/${id}/score`));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not reach the server');
    }
  }, [id]);
  useEffect(() => void load(), [load]);

  async function run(fn: () => Promise<Score>) {
    setBusy(true);
    setError(null);
    try {
      apply(await fn());
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not reach the server');
    } finally {
      setBusy(false);
    }
  }

  if (!score)
    return (
      <main className="score">
        <p className={error ? 'notice error' : 'muted'}>{error ?? 'Loading…'}</p>
      </main>
    );
  if (!score.scored)
    return (
      <main className="score">
        <h1>Score</h1>
        <p className="notice">This evaluation hasn&apos;t been scored yet.</p>
      </main>
    );

  const weightTotal = Object.values(weights).reduce((s, w) => s + (Number(w) || 0), 0);
  const changed = Object.keys(weights).some((k) => weights[k] !== score.rubric.weights[k]);

  return (
    <main className="score">
      <header className="score-head">
        <div>
          <h1>Score</h1>
          <p className="muted">
            Rubric: {score.rubric.name} v{score.rubric.version} · deterministic evidence decides{' '}
            {Math.round((score.deterministicShare ?? 1) * 100)}% of the total
          </p>
        </div>
        <div className={`total band-${score.band}`}>
          <span className="total-num">{fmt(score.total ?? 0)}</span>
          <span className="total-of">/ 100</span>
          <span className="band">{score.bandLabel}</span>
        </div>
      </header>

      {score.redFlags.length > 0 && (
        <section className="redflags" role="alert">
          <strong>Red flag{score.redFlags.length > 1 ? 's' : ''}</strong> (shown whatever the score)
          <ul>
            {score.redFlags.map((f) => (
              <li key={f.findingId}>
                {f.kind === 'committed_secret' ? 'Committed secret' : 'Auth bypass'}: {f.title}
              </li>
            ))}
          </ul>
        </section>
      )}
      {error && <p className="notice error">{error}</p>}

      <section className="categories">
        {score.categories.map((c) => (
          <CategoryCard
            key={c.category}
            c={c}
            busy={busy}
            onOverride={(raw, note) =>
              run(() =>
                api<Score>(`/evaluations/${id}/score/categories/${c.category}`, {
                  method: 'PUT',
                  body: { raw, note },
                }),
              )
            }
          />
        ))}
      </section>

      <section className="panel">
        <h2>Weights</h2>
        <p className="muted">
          Changing weights re-scores from the stored results; nothing runs again. Categories that
          don&apos;t apply (no viva yet) are left out and the rest rescaled to 100. The viva can
          carry at most 40% of the total.
        </p>
        <div className="weights">
          {score.categories.map((c) => (
            <label key={c.category}>
              <span>{c.label}</span>
              <input
                type="number"
                min={0}
                max={100}
                value={weights[c.category] ?? 0}
                onChange={(e) => setWeights({ ...weights, [c.category]: Number(e.target.value) })}
              />
            </label>
          ))}
        </div>
        <p className="muted">Total weight {fmt(weightTotal)} (any total works; it is rescaled).</p>
        <div className="row">
          <button
            disabled={busy || !changed}
            onClick={() =>
              run(() =>
                api<Score>(`/evaluations/${id}/score/rubric`, {
                  method: 'PUT',
                  body: { weights },
                }),
              )
            }
          >
            Re-score with these weights
          </button>
          {score.rubric.custom && (
            <button
              className="secondary"
              disabled={busy}
              onClick={() =>
                run(() => api<Score>(`/evaluations/${id}/score/rubric`, { method: 'DELETE' }))
              }
            >
              Back to the default weights
            </button>
          )}
        </div>
      </section>

      <section className="panel">
        <h2>Code quality</h2>
        <p className="muted">
          Lint, complexity, duplication and the AI review are shown in the report but carry no
          weight in the score.
        </p>
        <p>
          {SEVERITIES.filter((s) => score.codeQuality.findings[s])
            .map((s) => `${score.codeQuality.findings[s]} ${s}`)
            .join(' · ') || 'No code quality findings.'}
        </p>
      </section>

      {score.audit.length > 0 && (
        <section className="panel">
          <h2>Changes</h2>
          <ul className="audit">
            {score.audit.map((a) => (
              <li key={a.id}>
                <span className="muted">{new Date(a.at).toLocaleString()}</span>{' '}
                {ACTION_LABEL[a.action] ?? a.action}
                {a.target && a.target !== 'rubric' ? ` · ${a.target}` : ''}
                {a.action === 'score.override' && a.after
                  ? ` → ${(a.after as { override: number }).override}`
                  : ''}
                {a.note ? ` — “${a.note}”` : ''}
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

function CategoryCard({
  c,
  busy,
  onOverride,
}: {
  c: Category;
  busy: boolean;
  onOverride: (raw: number | null, note: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [raw, setRaw] = useState(String(c.effectiveRaw));
  const [note, setNote] = useState('');
  const d = c.details;
  const metrics = Object.entries(d.metrics ?? {}).filter(([, v]) => v !== null && v !== '');

  return (
    <article className={`card${c.included ? '' : ' excluded'}`}>
      <div className="card-head">
        <h3>{c.label}</h3>
        <span className={`tag ${c.source}`}>{SOURCE_LABEL[c.source]}</span>
        <div className="card-score">
          {c.included ? (
            <>
              <strong>{fmt(c.effectiveRaw)}</strong>
              <span className="muted">/100 × {fmt(c.weight)}% = </span>
              <strong>{fmt(c.weighted)}</strong>
            </>
          ) : (
            <span className="muted">Not counted</span>
          )}
        </div>
      </div>
      <div className="bar">
        <span style={{ width: `${c.included ? c.effectiveRaw : 0}%` }} />
      </div>
      {!c.included && d.reason && <p className="muted">{d.reason}</p>}
      {d.gate && <p className="gate">{d.gate}</p>}
      {c.override && (
        <p className="override">
          Overridden from {fmt(c.raw)} to {fmt(c.override.raw)}: “{c.override.note}”
        </p>
      )}
      <div className="row">
        <button className="link" onClick={() => setOpen(!open)}>
          {open ? 'Hide' : 'Show'} metrics, formula and evidence
        </button>
        <button className="link" onClick={() => setEditing(!editing)}>
          {c.override ? 'Change override' : 'Override'}
        </button>
      </div>

      {editing && (
        <form
          className="override-form"
          onSubmit={(e) => {
            e.preventDefault();
            void onOverride(Number(raw), note).then(() => setEditing(false));
          }}
        >
          <label>
            Score (0-100)
            <input
              type="number"
              min={0}
              max={100}
              step={0.5}
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
              required
            />
          </label>
          <label className="grow">
            Why (required, saved in the audit log)
            <input value={note} onChange={(e) => setNote(e.target.value)} minLength={5} required />
          </label>
          <button disabled={busy || note.trim().length < 5}>Save</button>
          {c.override && (
            <button
              type="button"
              className="secondary"
              disabled={busy || note.trim().length < 5}
              onClick={() => void onOverride(null, note).then(() => setEditing(false))}
            >
              Remove override
            </button>
          )}
        </form>
      )}

      {open && (
        <div className="details">
          <p>
            <strong>Formula.</strong> {d.formula}
          </p>
          {d.parts.length > 0 && (
            <table>
              <tbody>
                {d.parts.map((p) => (
                  <tr key={p.label}>
                    <td>{p.label}</td>
                    <td className="num">
                      {fmt(p.points)} / {fmt(p.max)}
                    </td>
                    <td className="muted">{p.detail}</td>
                  </tr>
                ))}
                {d.deductions.map((x) => (
                  <tr key={`d-${x.label}`} className="deduction">
                    <td>{x.label}</td>
                    <td className="num">−{fmt(x.points)}</td>
                    <td className="muted">{x.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {metrics.length > 0 && (
            <p className="metrics">
              {metrics.map(([k, v]) => (
                <span key={k}>
                  {k}: <code>{String(v)}</code>
                </span>
              ))}
            </p>
          )}
          {d.evidence.length > 0 && (
            <>
              <strong>Evidence</strong>
              <ul className="evidence">
                {d.evidence.map((e) => (
                  <li
                    key={
                      e.kind === 'finding'
                        ? e.findingId
                        : e.kind === 'artefact'
                          ? e.key
                          : e.sessionId
                    }
                  >
                    {e.kind === 'finding' ? (
                      <>
                        <span className={`sev ${e.severity}`}>{e.severity}</span> {e.title}
                      </>
                    ) : e.kind === 'artefact' ? (
                      <>
                        {e.label} <code className="muted">{e.key}</code>
                      </>
                    ) : (
                      e.label
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </article>
  );
}
