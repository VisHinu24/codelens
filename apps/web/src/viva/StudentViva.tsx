/**
 * The student's timed viva. The timer starts when they press Start; answers save while they
 * type; at zero the answers are submitted. The server holds the real deadline, so reloading the
 * page or changing the computer's clock changes nothing.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { QuestionText } from './QuestionText';
import type { PrivacyNotice as PrivacyNoticeData } from '@codelens/shared';
import { PrivacyNotice } from '../student/PrivacyNotice';

type Question = {
  id: string;
  position: number;
  kind: 'what' | 'why' | 'what_if';
  difficulty: string;
  question: string;
  /** Where the code sits in their app: feature, route, file. */
  context: string;
  file: string | null;
  answer: string;
};
type State = {
  status: 'created' | 'open' | 'submitted';
  timeLimitSec: number;
  questionCount: number;
  serverNow: string;
  deadlineAt: string | null;
  questions?: Question[];
  privacy?: PrivacyNoticeData | null;
};

const KIND_LABEL = { what: 'What', why: 'Why', what_if: 'What if' } as const;
const fmt = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function StudentViva({ token }: { token: string }) {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<'saved' | 'saving' | 'unsaved' | 'error'>('saved');
  const [now, setNow] = useState(Date.now());
  const offset = useRef(0);
  const dirty = useRef<Record<string, string>>({});
  const submitting = useRef(false);

  const load = useCallback(async () => {
    try {
      const s = await api<State>(`/viva/${token}`);
      offset.current = Date.parse(s.serverNow) - Date.now();
      setState(s);
      if (s.questions) setAnswers(Object.fromEntries(s.questions.map((q) => [q.id, q.answer])));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not reach the server');
    }
  }, [token]);
  useEffect(() => void load(), [load]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);

  const flush = useCallback(async () => {
    const batch = dirty.current;
    if (!Object.keys(batch).length) return;
    dirty.current = {};
    setSaved('saving');
    try {
      await api(`/viva/${token}/answers`, { method: 'PUT', body: { answers: batch } });
      setSaved(Object.keys(dirty.current).length ? 'unsaved' : 'saved');
    } catch (e) {
      dirty.current = { ...batch, ...dirty.current };
      setSaved('error');
      if (e instanceof ApiError && e.code === 'already_submitted') void load();
    }
  }, [token, load]);

  // Save a moment after typing stops, and before the tab closes.
  useEffect(() => {
    if (saved !== 'unsaved') return;
    const t = setTimeout(() => void flush(), 1500);
    return () => clearTimeout(t);
  }, [answers, saved, flush]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (Object.keys(dirty.current).length) e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  const submit = useCallback(async () => {
    if (submitting.current) return;
    submitting.current = true;
    try {
      await api(`/viva/${token}/submit`, { method: 'POST', body: { answers: dirty.current } });
      dirty.current = {};
    } catch {
      // The server may already have submitted it at the deadline; reloading shows the state.
    }
    await load();
  }, [token, load]);

  const remaining =
    state?.status === 'open' && state.deadlineAt
      ? Date.parse(state.deadlineAt) - (now + offset.current)
      : null;
  useEffect(() => {
    if (remaining !== null && remaining <= 0) void submit();
  }, [remaining, submit]);

  if (error)
    return (
      <Shell notice={state?.privacy}>
        <p className="notice error">{error}</p>
      </Shell>
    );
  if (!state)
    return (
      <Shell>
        <p>Loading…</p>
      </Shell>
    );

  if (state.status === 'submitted')
    return (
      <Shell notice={state?.privacy}>
        <h2>Submitted</h2>
        <p>Your answers have been handed in. Your evaluator will go through them with you.</p>
      </Shell>
    );

  if (state.status === 'created')
    return (
      <Shell notice={state?.privacy}>
        <h2>Viva about your project</h2>
        <ul className="rules">
          <li>
            {state.questionCount} questions about your own code. You have{' '}
            <strong>{Math.round(state.timeLimitSec / 60)} minutes</strong> from when you press
            Start.
          </li>
          <li>
            Answer in your own words, in 2 to 4 sentences each. Explain what the code does and why.
          </li>
          <li>Answers save as you type. When time runs out, what you have written is submitted.</li>
          <li>
            Don't use AI tools or copy from the code: the evaluator will discuss your answers with
            you.
          </li>
        </ul>
        <button
          className="primary"
          onClick={async () => {
            await api(`/viva/${token}/start`, { method: 'POST' });
            await load();
          }}
        >
          Start the viva
        </button>
      </Shell>
    );

  const qs = state.questions ?? [];
  const low = remaining !== null && remaining < 60_000;
  return (
    <Shell notice={state?.privacy}>
      <div className="timerbar">
        <span className={low ? 'timer low' : 'timer'}>
          {remaining === null ? '' : fmt(remaining)}
        </span>
        <span className="savestate">
          {saved === 'saving'
            ? 'Saving…'
            : saved === 'error'
              ? 'Not saved, retrying…'
              : saved === 'unsaved'
                ? 'Unsaved changes'
                : 'All answers saved'}
        </span>
        <button
          className="primary"
          onClick={() => {
            if (window.confirm('Hand in your answers now? You cannot change them afterwards.'))
              void submit();
          }}
        >
          Submit answers
        </button>
      </div>
      <ol className="questions">
        {qs.map((q) => (
          <li key={q.id}>
            <div className="qhead">
              <span className={`tag ${q.kind}`}>{KIND_LABEL[q.kind]}</span>
              <span className="tag">{q.difficulty}</span>
              {!q.context && q.file && <span className="file">{q.file}</span>}
            </div>
            {q.context && (
              <p className="context">
                <QuestionText text={q.context} />
              </p>
            )}
            <p className="qtext">
              <QuestionText text={q.question} />
            </p>
            <textarea
              aria-label={`Answer to question ${q.position}`}
              rows={4}
              maxLength={4000}
              value={answers[q.id] ?? ''}
              onChange={(e) => {
                const v = e.target.value;
                setAnswers((a) => ({ ...a, [q.id]: v }));
                dirty.current[q.id] = v;
                setSaved('unsaved');
              }}
              onBlur={() => void flush()}
            />
          </li>
        ))}
      </ol>
    </Shell>
  );
}

function Shell({
  children,
  notice,
}: {
  children: React.ReactNode;
  notice?: PrivacyNoticeData | null;
}) {
  return (
    <main className="viva">
      <header>
        <h1>CodeLens viva</h1>
      </header>
      {children}
      <div className="mt-8">
        <PrivacyNotice notice={notice} />
      </div>
    </main>
  );
}
