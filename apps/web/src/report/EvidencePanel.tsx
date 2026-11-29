import type { EvidenceDetail } from '@codelens/shared';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { api } from '../api';

export type EvidenceTarget = { evidenceId: string } | { trace: number };

const KIND_LABEL = {
  file: 'Source',
  log: 'Log',
  api_trace: 'API request',
  tool: 'Tool result',
} as const;

function Lens({ children }: { children: ReactNode }) {
  const corner = 'pointer-events-none absolute size-2 border-bracket';
  return (
    <div className="relative p-2">
      <i className={`${corner} top-0 left-0 border-t-[1.5px] border-l-[1.5px]`} />
      <i className={`${corner} top-0 right-0 border-t-[1.5px] border-r-[1.5px]`} />
      <i className={`${corner} bottom-0 left-0 border-b-[1.5px] border-l-[1.5px]`} />
      <i className={`${corner} right-0 bottom-0 border-r-[1.5px] border-b-[1.5px]`} />
      {children}
    </div>
  );
}

const Code = ({ text }: { text: string }) => (
  <pre className="overflow-x-auto rounded-lg bg-surface p-3 font-mono text-xs leading-5 whitespace-pre-wrap ring-1 ring-line ring-inset [overflow-wrap:anywhere]">
    {text}
  </pre>
);

function Trace({ item }: { item: Extract<EvidenceDetail, { kind: 'api_trace' }> }) {
  const headers = Object.entries(item.request.headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
  const r = item.response;
  return (
    <>
      <section className="grid gap-2">
        <h3 className="font-medium">Request</h3>
        <Code
          text={`${item.request.method} ${item.request.url}\n${headers}${
            item.request.body ? `\n\n${item.request.body}` : ''
          }`}
        />
      </section>
      <section className="grid gap-2">
        <h3 className="font-medium">Response</h3>
        <Lens>
          <Code
            text={
              'error' in r
                ? `No response · ${r.ms} ms\n\n${r.error}`
                : `HTTP ${r.status} · ${r.ms} ms · ${r.contentType}\n\n${r.body}`
            }
          />
        </Lens>
      </section>
      <p className="font-mono text-xs text-fg-3">
        Test case: {item.case.replace(/_/g, ' ')}
        {item.crashed ? ' · the server crashed' : ''}
      </p>
    </>
  );
}

export function EvidencePanel({
  evaluationId,
  target,
  onClose,
}: {
  evaluationId: string;
  target: EvidenceTarget;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const path =
    'trace' in target
      ? `/evaluations/${evaluationId}/traces/${target.trace}`
      : `/evaluations/${evaluationId}/evidence/${target.evidenceId}`;
  const query = useQuery({
    queryKey: ['evidence', path],
    queryFn: () => api<EvidenceDetail>(path),
    retry: false,
  });

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      previous?.focus?.();
    };
  }, [onClose]);

  const item = query.data;
  return (
    <>
      <div className="fixed inset-0 z-40 bg-[#0b0b0c]/40" onClick={onClose} />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Evidence"
        className="fixed top-0 right-0 bottom-0 z-50 flex w-[min(560px,100vw)] flex-col bg-bg shadow-[-1px_0_0_var(--line),-24px_0_48px_rgb(0_0_0/0.28)]"
      >
        <header className="flex items-start justify-between gap-3 border-b border-line p-5">
          <div className="min-w-0">
            <div className="text-[13px] text-fg-3">{item ? KIND_LABEL[item.kind] : 'Evidence'}</div>
            <h2 className="text-lg font-medium [overflow-wrap:anywhere]">
              {item?.label ?? 'Loading'}
            </h2>
          </div>
          <button
            ref={closeRef}
            type="button"
            aria-label="Close evidence"
            onClick={onClose}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-md ring-1 ring-line ring-inset hover:bg-raised"
          >
            <X size={16} strokeWidth={1.5} />
          </button>
        </header>
        <div className="grid content-start gap-4 overflow-y-auto p-5">
          {query.isError && <p className="text-fg-2">This evidence is unavailable.</p>}
          {item?.summary && <p className="text-fg-2">{item.summary}</p>}
          {item?.kind === 'file' &&
            (item.snippet ? (
              <Lens>
                <Code text={item.snippet} />
              </Lens>
            ) : (
              <p className="text-fg-2">
                The location is recorded. The source itself is deleted after the run.
              </p>
            ))}
          {item?.kind === 'log' && (
            <Lens>
              <div className="overflow-x-auto rounded-lg bg-surface py-3 font-mono text-xs leading-5 ring-1 ring-line ring-inset">
                {item.lines.map((l) => (
                  <div
                    key={l.number}
                    className={`grid min-w-max grid-cols-[48px_max-content] pr-4 whitespace-pre ${
                      l.cited ? 'bg-lime text-on-lime' : ''
                    }`}
                  >
                    <i
                      className={`pr-3 text-right not-italic select-none ${
                        l.cited ? '' : 'text-fg-3'
                      }`}
                    >
                      {l.number}
                    </i>
                    <span>{l.text}</span>
                  </div>
                ))}
              </div>
            </Lens>
          )}
          {item?.kind === 'api_trace' && <Trace item={item} />}
          {item?.kind === 'tool' && (
            <p className="font-mono text-xs text-fg-2">
              {item.tool}
              {item.ruleId ? ` · ${item.ruleId}` : ''}
            </p>
          )}
        </div>
      </aside>
    </>
  );
}
