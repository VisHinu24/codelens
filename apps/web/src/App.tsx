import { STAGES } from '@codelens/shared';
import { useEffect, useState } from 'react';

type Health = { database: 'ok' | 'down'; manifestSchemaVersion: number };

// Placeholder shell; the real report UI is Phase 14.
export function App() {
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
