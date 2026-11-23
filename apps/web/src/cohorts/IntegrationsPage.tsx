import { WEBHOOK_EVENTS, type CohortSummary, type WebhookView } from '@codelens/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { Button, buttonClass } from '../ui/Button';

const field =
  'h-9 min-w-0 rounded-lg border border-line bg-bg px-3 text-fg placeholder:text-fg-3 focus:outline-2 focus:outline-bracket';

export function IntegrationsPage() {
  const client = useQueryClient();
  const cohorts = useQuery({
    queryKey: ['cohorts'],
    queryFn: () => api<{ items: CohortSummary[] }>('/cohorts'),
  });
  const hooks = useQuery({
    queryKey: ['webhooks'],
    queryFn: () => api<{ items: WebhookView[] }>('/webhooks'),
  });
  const [picked, setPicked] = useState('');
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<string[]>([...WEBHOOK_EVENTS]);
  const [secret, setSecret] = useState<string | null>(null);
  const cohortId = picked || cohorts.data?.items[0]?.id || '';

  const create = useMutation({
    mutationFn: () =>
      api<{ secret: string }>('/webhooks', {
        method: 'POST',
        body: { url: url.trim(), events },
      }),
    onSuccess: (r) => {
      setSecret(r.secret);
      setUrl('');
      void client.invalidateQueries({ queryKey: ['webhooks'] });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/webhooks/${id}`, { method: 'DELETE' }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['webhooks'] }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSecret(null);
    if (url.trim() && events.length) create.mutate();
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <header>
        <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em]">
          Grades and webhooks
        </h1>
        <p className="mt-1 text-fg-2">Send results to your LMS or another system</p>
      </header>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="grid content-start gap-4 rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
          <div>
            <h2 className="text-lg font-medium">Grade export</h2>
            <p className="mt-1 text-[13px] text-fg-2">
              Moodle uses each student&apos;s ID, and Classroom their email. Students without one
              are left out of that file.
            </p>
          </div>
          {cohorts.data?.items.length ? (
            <>
              <label className="grid gap-1 text-[13px] text-fg-2" htmlFor="export-cohort">
                Cohort
                <select
                  id="export-cohort"
                  value={cohortId}
                  onChange={(e) => setPicked(e.target.value)}
                  className={field}
                >
                  {cohorts.data.items.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex flex-wrap gap-2">
                {[
                  ['moodle', 'Moodle CSV'],
                  ['classroom', 'Google Classroom CSV'],
                  ['grades', 'Full gradebook'],
                ].map(([format, label]) => (
                  <a
                    key={format}
                    href={`/api/cohorts/${cohortId}/export.csv?format=${format}`}
                    download
                    className={buttonClass('secondary')}
                  >
                    <Download size={16} strokeWidth={1.5} />
                    {label}
                  </a>
                ))}
              </div>
            </>
          ) : (
            <p className="text-fg-2">Create a cohort to export grades.</p>
          )}
        </section>

        <section className="grid content-start gap-4 rounded-xl bg-surface p-5 ring-1 ring-line ring-inset">
          <div>
            <h2 className="text-lg font-medium">Webhooks</h2>
            <p className="mt-1 text-[13px] text-fg-2">
              Signed notifications with ids, status and scores. They never include code or viva
              content.
            </p>
          </div>
          <form onSubmit={submit} className="grid gap-3">
            <label className="grid gap-1 text-[13px] text-fg-2" htmlFor="webhook-url">
              Public https URL
              <input
                id="webhook-url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://grades.example.edu/codelens"
                spellCheck={false}
                className={`${field} font-mono text-xs`}
              />
            </label>
            <fieldset className="flex flex-wrap gap-x-4 gap-y-1">
              <legend className="mb-1 text-[13px] text-fg-2">Events</legend>
              {WEBHOOK_EVENTS.map((ev) => (
                <label key={ev} className="flex items-center gap-1.5 font-mono text-xs">
                  <input
                    type="checkbox"
                    checked={events.includes(ev)}
                    onChange={(e) =>
                      setEvents((x) => (e.target.checked ? [...x, ev] : x.filter((v) => v !== ev)))
                    }
                    className="accent-[var(--bracket)]"
                  />
                  {ev}
                </label>
              ))}
            </fieldset>
            <div>
              <Button type="submit" disabled={!url.trim() || !events.length || create.isPending}>
                <Plus size={16} strokeWidth={1.5} />
                Add webhook
              </Button>
            </div>
            {create.isError && (
              <p role="alert" className="text-[13px]">
                {create.error.message}
              </p>
            )}
            {secret && (
              <div className="grid gap-1 rounded-lg bg-raised p-3">
                <label className="text-[13px] text-fg-2" htmlFor="webhook-secret">
                  Signing secret. Copy it now, it can&apos;t be shown again
                </label>
                <input
                  id="webhook-secret"
                  readOnly
                  value={secret}
                  onFocus={(e) => e.target.select()}
                  className="h-9 rounded-lg border border-line bg-bg px-2 font-mono text-xs"
                />
              </div>
            )}
          </form>
          {!!hooks.data?.items.length && (
            <ul>
              {hooks.data.items.map((h) => (
                <li
                  key={h.id}
                  className="flex items-center justify-between gap-3 border-t border-line py-2"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-mono text-xs">{h.url}</span>
                    <span className="text-xs text-fg-3">
                      {h.lastDelivery
                        ? `Last delivery ${h.lastDelivery.status}${
                            h.lastDelivery.responseCode ? ` (${h.lastDelivery.responseCode})` : ''
                          }`
                        : 'No deliveries yet'}
                    </span>
                  </span>
                  <button
                    type="button"
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(h.id)}
                    className="h-7 shrink-0 rounded-md px-2.5 text-[13px] font-medium ring-1 ring-line ring-inset hover:bg-raised"
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
