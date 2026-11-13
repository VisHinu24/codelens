import { STAGES } from '@codelens/shared';
import { useEffect, useState } from 'react';
import { EvaluatorScore } from './score/EvaluatorScore';
import './score/score.css';
import { EvaluatorViva } from './viva/EvaluatorViva';
import { StudentViva } from './viva/StudentViva';
import './viva/viva.css';

type Health = { database: 'ok' | 'down'; manifestSchemaVersion: number };

// Placeholder shell with the viva and score pages; the real report UI and routing are Phase 14.
export function App() {
  const path = window.location.pathname;
  const student = /^\/viva\/([A-Za-z0-9_-]{43})\/?$/.exec(path);
  if (student) return <StudentViva token={student[1]!} />;
  const evaluator = /^\/evaluations\/([a-z0-9]{20,32})\/viva\/?$/.exec(path);
  if (evaluator) return <EvaluatorViva id={evaluator[1]!} />;
  const score = /^\/evaluations\/([a-z0-9]{20,32})\/score\/?$/.exec(path);
  if (score) return <EvaluatorScore id={score[1]!} />;
  return <Home />;
}

function Home() {
  const [health, setHealth] = useState<Health | 'unreachable' | null>(null);

  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json() as Promise<Health>)
      .then(setHealth)
      .catch(() => setHealth('unreachable'));
  }, []);

  return (
    <main
      style={{
        fontFamily: 'system-ui, sans-serif',
        maxWidth: 640,
        margin: '48px auto',
        padding: '0 16px',
      }}
    >
      <h1>CodeLens</h1>
      <p>
        API:{' '}
        {health === null
          ? 'checking…'
          : health === 'unreachable'
            ? 'unreachable'
            : `up, database ${health.database}`}
      </p>
      <p>Pipeline stages: {STAGES.join(' → ')}</p>
    </main>
  );
}
