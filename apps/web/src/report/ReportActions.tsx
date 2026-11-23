import type { ShareView } from '@codelens/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Download, Share2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Button, buttonClass } from '../ui/Button';

type PdfState = {
  id: string | null;
  status: 'none' | 'queued' | 'running' | 'completed' | 'failed';
  error: string | null;
};

/** Generates the PDF for the report as it is now, then offers it. */
export function PdfButton({ id, version }: { id: string; version: string }) {
  const client = useQueryClient();
  const state = useQuery({
    queryKey: ['pdf', id, version],
    queryFn: () => api<PdfState>(`/evaluations/${id}/report/pdf`),
    refetchInterval: (q) =>
      q.state.data?.status === 'queued' || q.state.data?.status === 'running' ? 1000 : false,
  });
  const start = useMutation({
    mutationFn: () => api<PdfState>(`/evaluations/${id}/report/pdf`, { method: 'POST' }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['pdf', id, version] }),
  });
  const status = state.data?.status;
  if (status === 'completed') {
    return (
      <a
        href={`/api/evaluations/${id}/report/pdf/download`}
        download
        className={buttonClass('secondary')}
      >
        <Download size={16} strokeWidth={1.5} />
        Download PDF
      </a>
    );
  }
  const busy = start.isPending || status === 'queued' || status === 'running';
  const error = start.error?.message ?? (status === 'failed' ? state.data?.error : null);
  return (
    <span className="inline-flex flex-col">
      <Button disabled={busy} onClick={() => start.mutate()}>
        <Download size={16} strokeWidth={1.5} />
        {busy ? 'Making PDF' : status === 'failed' ? 'Try PDF again' : 'PDF'}
      </Button>
      {error && (
        <span role="alert" className="mt-1 max-w-56 text-xs text-fg-2">
          {error}
        </span>
      )}
    </span>
  );
}

function ShareRow({ s, evaluationId }: { s: ShareView; evaluationId: string }) {
  const client = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => api(`/evaluations/${evaluationId}/shares/${s.id}`, { method: 'DELETE' }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['shares', evaluationId] }),
  });
  const expired = new Date(s.expiresAt) <= new Date();
  const state = s.revokedAt
    ? 'Revoked'
    : expired
      ? 'Expired'
      : `Until ${new Date(s.expiresAt).toLocaleDateString()}`;
  return (
    <li className="flex items-center justify-between gap-3 border-b border-line py-2 last:border-b-0">
      <span className="min-w-0">
        <span className="capitalize">{s.audience}</span>
        <span className="ml-2 font-mono text-xs text-fg-3">
          {state} · {s.viewCount} {s.viewCount === 1 ? 'view' : 'views'}
        </span>
      </span>
      {!s.revokedAt && !expired && (
        <button
          type="button"
          disabled={revoke.isPending}
          onClick={() => revoke.mutate()}
          className="h-7 shrink-0 rounded-md px-2.5 text-[13px] font-medium ring-1 ring-line ring-inset hover:bg-raised"
        >
          Revoke
        </button>
      )}
    </li>
  );
}

/** Read-only links. The address is shown once; only its hash is stored. */
export function ShareButton({ id }: { id: string }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [audience, setAudience] = useState<'reviewer' | 'student'>('student');
  const [days, setDays] = useState(30);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  const shares = useQuery({
    queryKey: ['shares', id],
    queryFn: () => api<{ items: ShareView[] }>(`/evaluations/${id}/shares`),
    enabled: open,
  });
  const create = useMutation({
    mutationFn: () =>
      api<ShareView & { path: string }>(`/evaluations/${id}/shares`, {
        method: 'POST',
        body: { audience, expiresInDays: days },
      }),
    onSuccess: (s) => {
      setLink(`${window.location.origin}${s.path}`);
      setCopied(false);
      void client.invalidateQueries({ queryKey: ['shares', id] });
    },
  });

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        <Share2 size={16} strokeWidth={1.5} />
        Share
      </Button>
      {open && (
        <>
          <div className="fixed inset-0 z-40 bg-[#0b0b0c]/40" onClick={() => setOpen(false)} />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Share report"
            className="fixed top-0 right-0 bottom-0 z-50 flex w-[min(480px,100vw)] flex-col overflow-y-auto bg-bg shadow-[-1px_0_0_var(--line),-24px_0_48px_rgb(0_0_0/0.28)]"
          >
            <header className="flex items-center justify-between gap-3 border-b border-line p-5">
              <h2 className="text-lg font-medium">Share report</h2>
              <button
                ref={closeRef}
                type="button"
                aria-label="Close"
                onClick={() => setOpen(false)}
                className="inline-flex size-8 items-center justify-center rounded-md ring-1 ring-line ring-inset hover:bg-raised"
              >
                <X size={16} strokeWidth={1.5} />
              </button>
            </header>
            <div className="grid gap-5 p-5">
              <fieldset className="grid gap-2">
                <legend className="mb-1 text-[13px] text-fg-2">Who is this link for</legend>
                {(
                  [
                    ['student', 'Student', 'Scores, run result and issues to fix'],
                    ['reviewer', 'Reviewer', 'Also shows override notes and similarity signals'],
                  ] as const
                ).map(([value, label, hint]) => (
                  <label
                    key={value}
                    className={`flex cursor-pointer gap-3 rounded-lg p-3 ring-1 ring-inset ${
                      audience === value ? 'bg-raised ring-bracket' : 'ring-line'
                    }`}
                  >
                    <input
                      type="radio"
                      name="share-audience"
                      value={value}
                      checked={audience === value}
                      onChange={() => {
                        setAudience(value);
                        setLink(null);
                      }}
                      className="mt-0.5 accent-[var(--bracket)]"
                    />
                    <span>
                      <span className="block font-medium">{label}</span>
                      <span className="text-[13px] text-fg-2">{hint}</span>
                    </span>
                  </label>
                ))}
                <p className="text-[13px] text-fg-3">
                  Viva questions, answers, logs and API traces are never included.
                </p>
              </fieldset>
              <label className="grid gap-1 text-[13px] text-fg-2" htmlFor="share-days">
                Expires after
                <select
                  id="share-days"
                  value={days}
                  onChange={(e) => setDays(Number(e.target.value))}
                  className="h-9 rounded-lg border border-line bg-bg px-3 text-fg"
                >
                  {[7, 14, 30, 60, 90].map((d) => (
                    <option key={d} value={d}>
                      {d} days
                    </option>
                  ))}
                </select>
              </label>
              <Button variant="lime" disabled={create.isPending} onClick={() => create.mutate()}>
                Create link
              </Button>
              {create.isError && (
                <p role="alert" className="text-[13px]">
                  {create.error.message}
                </p>
              )}
              {link && (
                <div className="grid gap-2 rounded-lg bg-raised p-3">
                  <label className="text-[13px] text-fg-2" htmlFor="share-link">
                    Copy it now. It can&apos;t be shown again
                  </label>
                  <div className="flex gap-2">
                    <input
                      id="share-link"
                      readOnly
                      value={link}
                      onFocus={(e) => e.target.select()}
                      className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-bg px-2 font-mono text-xs"
                    />
                    <Button
                      onClick={() => {
                        void navigator.clipboard
                          ?.writeText(link)
                          .then(() => setCopied(true))
                          .catch(() => document.getElementById('share-link')?.focus());
                      }}
                    >
                      {copied ? (
                        <Check size={16} strokeWidth={1.5} />
                      ) : (
                        <Copy size={16} strokeWidth={1.5} />
                      )}
                      {copied ? 'Copied' : 'Copy'}
                    </Button>
                  </div>
                  <p className="text-[13px] text-fg-3">
                    Opens only on this machine until sign-in ships in Phase 15.
                  </p>
                </div>
              )}
              {!!shares.data?.items.length && (
                <section>
                  <h3 className="mb-1 font-medium">Links</h3>
                  <ul>
                    {shares.data.items.map((s) => (
                      <ShareRow key={s.id} s={s} evaluationId={id} />
                    ))}
                  </ul>
                </section>
              )}
            </div>
          </aside>
        </>
      )}
    </>
  );
}
