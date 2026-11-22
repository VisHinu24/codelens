/**
 * The evaluator's viva page: questions with expected answers and the code they target, a timed
 * session link for the student, the student's answers with AI grades, and overrides. A basic
 * page until the report UI (Phase 14).
 */
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { QuestionText } from './QuestionText';

type Question = {
  id: string;
  position: number;
  kind: 'what' | 'why' | 'what_if';
  difficulty: string;
  question: string;
  context: string;
  expectedAnswer: string;
  codeRef: { file: string; line: number; endLine: number };
  code: string;
  studentAnswer: string | null;
  grade: number | null;
  ai: { grade: number; verdict: string; feedback: string } | null;
  override: { grade: number; note: string | null } | null;
};
type Session = {
  id: string;
  status: string;
  timeLimitSec: number;
  startedAt: string | null;
  deadlineAt: string | null;
  submittedAt: string | null;
  gradingError: string | null;
};
type Viva = {
  score: {
    questions: number;
    answered: number;
    graded: number;
    overridden: number;
    percent: number | null;
  };
  session: Session | null;
  questions: Question[];
};

const KIND_LABEL = { what: 'What', why: 'Why', what_if: 'What if' } as const;
const STATUS_LABEL: Record<string, string> = {
  created: 'Link created, not started',
  open: 'In progress',
  submitted: 'Submitted, grading…',
  graded: 'Graded',
  grading_failed: 'Grading failed',
};

export function EvaluatorViva({ id }: { id: string }) {
  const [viva, setViva] = useState<Viva | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [minutes, setMinutes] = useState(30);

  const load = useCallback(async () => {
    try {
      setViva(await api<Viva>(`/evaluations/${id}/viva`));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not reach the server');
    }
  }, [id]);
  useEffect(() => void load(), [load]);
  // While the student is answering or grading runs, refresh every few seconds.
  useEffect(() => {
    const s = viva?.session?.status;
    if (s !== 'open' && s !== 'submitted') return;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [viva?.session?.status, load]);

  if (error)
    return (
      <main className="viva">
        <p className="notice error">{error}</p>
      </main>
    );
  if (!viva)
    return (
      <main className="viva">
        <p>Loading…</p>
      </main>
    );

  const startSession = async (replace: boolean) => {
    if (
      replace &&
      !window.confirm('Start a new session? The current answers and grades are cleared.')
    )
      return;
    const s = await api<{ studentPath: string }>(`/evaluations/${id}/viva/sessions`, {
      method: 'POST',
      body: { timeLimitMinutes: minutes, replace },
    });
    setLink(`${window.location.origin}${s.studentPath}`);
    await load();
  };

  const { score, session } = viva;
  return (
    <main className="viva wide">
      <header>
        <h1>Viva questions</h1>
        <p className="muted">
          Written by AI from this project's code; each points at the code it is about. Grades are AI
          suggestions until you override them.
        </p>
      </header>

      <section className="panel">
        {session ? (
          <p>
            Live viva: <strong>{STATUS_LABEL[session.status] ?? session.status}</strong>
            {session.gradingError && <span className="error"> — {session.gradingError}</span>}
            {' · '}
            {score.answered}/{score.questions} answered
            {score.percent !== null && (
              <>
                {' · '}score <strong>{score.percent}%</strong>
                {score.overridden ? ` (${score.overridden} overridden)` : ''}
              </>
            )}
          </p>
        ) : (
          <p>
            No live viva yet. You can ask these questions in person, or send the student a timed
            link.
          </p>
        )}
        {link && (
          <p className="link">
            Student link (shown once): <code>{link}</code>{' '}
            <button onClick={() => void navigator.clipboard.writeText(link)}>Copy</button>
          </p>
        )}
        <div className="row">
          <label>
            Time limit{' '}
            <input
              type="number"
              min={5}
              max={180}
              value={minutes}
              onChange={(e) => setMinutes(Number(e.target.value))}
            />{' '}
            min
          </label>
          <button className="primary" onClick={() => void startSession(!!session)}>
            {session ? 'New session' : 'Create student link'}
          </button>
          {session && ['submitted', 'graded', 'grading_failed'].includes(session.status) && (
            <button
              onClick={async () => {
                await api(`/evaluations/${id}/viva/sessions/${session.id}/grade`, {
                  method: 'POST',
                });
                await load();
              }}
            >
              Grade again
            </button>
          )}
        </div>
      </section>

      <ol className="questions">
        {viva.questions.map((q) => (
          <QuestionCard key={q.id} evaluationId={id} q={q} onChange={load} />
        ))}
      </ol>
    </main>
  );
}

function QuestionCard({
  evaluationId,
  q,
  onChange,
}: {
  evaluationId: string;
  q: Question;
  onChange: () => Promise<void>;
}) {
  const [grade, setGrade] = useState(q.override ? String(q.override.grade * 10) : '');
  const [note, setNote] = useState(q.override?.note ?? '');
  const save = async (value: number | null) => {
    await api(`/evaluations/${evaluationId}/viva/questions/${q.id}`, {
      method: 'PATCH',
      body: value === null ? { grade: null } : { grade: value / 10, ...(note ? { note } : {}) },
    });
    if (value === null) {
      setGrade('');
      setNote('');
    }
    await onChange();
  };
  return (
    <li>
      <div className="qhead">
        <span className={`tag ${q.kind}`}>{KIND_LABEL[q.kind]}</span>
        <span className="tag">{q.difficulty}</span>
        <span className="file">
          {q.codeRef.file}:{q.codeRef.line}
          {q.codeRef.endLine !== q.codeRef.line ? `-${q.codeRef.endLine}` : ''}
        </span>
        {q.grade !== null && <span className="grade">{Math.round(q.grade * 100) / 10}/10</span>}
      </div>
      {q.context && (
        <p className="context">
          <QuestionText text={q.context} />
        </p>
      )}
      <p className="qtext">
        <QuestionText text={q.question} />
      </p>
      <p>
        <span className="label">Expected answer</span> {q.expectedAnswer}
      </p>
      <details>
        <summary>Code</summary>
        <pre>{q.code}</pre>
      </details>
      {q.studentAnswer !== null && (
        <p>
          <span className="label">Student</span> {q.studentAnswer.trim() || <em>no answer</em>}
        </p>
      )}
      {q.ai && (
        <p className="muted">
          <span className="label">AI grade</span> {Math.round(q.ai.grade * 10)}/10 (
          {q.ai.verdict.replace('_', ' ')}) — {q.ai.feedback}
        </p>
      )}
      {q.ai && (
        <div className="row">
          <label>
            Your grade{' '}
            <input
              type="number"
              min={0}
              max={10}
              step={0.5}
              value={grade}
              onChange={(e) => setGrade(e.target.value)}
            />
            /10
          </label>
          <input
            className="note"
            placeholder="Note (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button
            disabled={grade === '' || Number.isNaN(Number(grade))}
            onClick={() => void save(Number(grade))}
          >
            Override
          </button>
          {q.override && <button onClick={() => void save(null)}>Use AI grade</button>}
        </div>
      )}
    </li>
  );
}
