/**
 * Admins: the org's people (users and invites), its privacy settings (retention, notice
 * contact, lawful basis, AI use, sign-in domains), and erasure requests.
 */
import { LAWFUL_BASES, USER_ROLES, type OrgSettings, type UserRoleName } from '@codelens/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useAuth } from '../auth/useAuth';
import { Button } from '../ui/Button';

const field =
  'h-9 min-w-0 rounded-lg border border-line bg-bg px-3 text-fg placeholder:text-fg-3 focus:outline-2 focus:outline-bracket';
const label = 'grid min-w-0 gap-1 text-[13px] text-fg-2';
const panel = 'grid content-start gap-4 rounded-xl bg-surface p-5 ring-1 ring-line ring-inset';
const small =
  'h-7 shrink-0 rounded-md px-2.5 text-[13px] font-medium ring-1 ring-line ring-inset hover:bg-raised disabled:opacity-40';

type OrgUser = {
  id: string;
  email: string;
  name: string | null;
  role: UserRoleName;
  signedInWithGoogle: boolean;
};
type Invite = {
  id: string;
  email: string;
  role: UserRoleName;
  expiresAt: string;
  expired: boolean;
};
type Settings = OrgSettings & { name: string };

const BASIS_LABEL: Record<(typeof LAWFUL_BASES)[number], string> = {
  consent: 'Student consent',
  legitimate_use: 'Legitimate use by the college',
};

function ErrorLine({ error }: { error: Error | null }) {
  return error ? (
    <p role="alert" className="text-[13px]">
      {error.message}
    </p>
  ) : null;
}

function People() {
  const client = useQueryClient();
  const me = useAuth();
  const users = useQuery({
    queryKey: ['org', 'users'],
    queryFn: () => api<{ items: OrgUser[] }>('/org/users'),
  });
  const invites = useQuery({
    queryKey: ['org', 'invites'],
    queryFn: () => api<{ items: Invite[] }>('/org/invites'),
  });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRoleName>('evaluator');
  const refresh = () => client.invalidateQueries({ queryKey: ['org'] });

  const invite = useMutation({
    mutationFn: () => api('/org/invites', { method: 'POST', body: { email: email.trim(), role } }),
    onSuccess: () => {
      setEmail('');
      void refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api(`/org/invites/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const changeRole = useMutation({
    mutationFn: (v: { id: string; role: UserRoleName }) =>
      api(`/org/users/${v.id}`, { method: 'PATCH', body: { role: v.role } }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/org/users/${id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (email.trim()) invite.mutate();
  };

  return (
    <section className={panel}>
      <div>
        <h2 className="text-lg font-medium">People</h2>
        <p className="mt-1 text-[13px] text-fg-2">
          Invited people sign in with Google using that email. A role change or removal signs them
          out everywhere
        </p>
      </div>
      <form
        onSubmit={submit}
        className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_140px_auto] sm:items-end"
      >
        <label className={label} htmlFor="invite-email">
          Email
          <input
            id="invite-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="faculty@college.edu"
            className={field}
          />
        </label>
        <label className={label} htmlFor="invite-role">
          Role
          <select
            id="invite-role"
            value={role}
            onChange={(e) => setRole(e.target.value as UserRoleName)}
            className={field}
          >
            {USER_ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit" disabled={!email.trim() || invite.isPending}>
          <Plus size={16} strokeWidth={1.5} />
          Invite
        </Button>
      </form>
      <ErrorLine error={invite.error ?? changeRole.error ?? remove.error} />

      <ul className="grid">
        {users.data?.items.map((u) => (
          <li
            key={u.id}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-t border-line py-2.5 sm:grid-cols-[minmax(0,1fr)_120px_auto]"
          >
            <span className="min-w-0">
              <span className="block truncate">{u.name ?? u.email}</span>
              <span className="block truncate font-mono text-xs text-fg-3">
                {u.email}
                {u.signedInWithGoogle ? '' : ' · not signed in yet'}
              </span>
            </span>
            <select
              aria-label={`Role of ${u.email}`}
              value={u.role}
              disabled={u.id === me.data?.id || changeRole.isPending}
              onChange={(e) =>
                changeRole.mutate({ id: u.id, role: e.target.value as UserRoleName })
              }
              className={`${field} h-8 max-sm:col-start-1`}
            >
              {USER_ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={u.id === me.data?.id || remove.isPending}
              onClick={() => {
                if (
                  window.confirm(`Remove ${u.email}? They are signed out and can't sign in again.`)
                )
                  remove.mutate(u.id);
              }}
              className={small}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>

      {!!invites.data?.items.length && (
        <div className="grid gap-1">
          <h3 className="text-[13px] text-fg-2">Open invites</h3>
          <ul>
            {invites.data.items.map((i) => (
              <li
                key={i.id}
                className="flex items-center justify-between gap-3 border-t border-line py-2"
              >
                <span className="min-w-0 truncate font-mono text-xs">
                  {i.email} · {i.role}
                  <span className="text-fg-3">
                    {i.expired
                      ? ' · expired'
                      : ` · until ${new Date(i.expiresAt).toLocaleDateString()}`}
                  </span>
                </span>
                <button
                  type="button"
                  disabled={revoke.isPending}
                  onClick={() => revoke.mutate(i.id)}
                  className={small}
                >
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function OrgSettingsForm() {
  const client = useQueryClient();
  const settings = useQuery({
    queryKey: ['org', 'settings'],
    queryFn: () => api<Settings>('/org/settings'),
  });
  const [draft, setDraft] = useState<Settings | null>(null);
  const [domains, setDomains] = useState('');
  useEffect(() => {
    if (settings.data) {
      setDraft(settings.data);
      setDomains(settings.data.allowedDomains.join(', '));
    }
  }, [settings.data]);
  const save = useMutation({
    mutationFn: (d: Settings) =>
      api<Settings>('/org/settings', {
        method: 'PATCH',
        body: {
          sourceRetentionDays: d.sourceRetentionDays,
          grievanceContact: d.grievanceContact?.trim() || null,
          lawfulBasis: d.lawfulBasis,
          aiAllowed: d.aiAllowed,
          allowedDomains: domains
            .split(/[\s,]+/)
            .map((x) => x.trim())
            .filter(Boolean),
          domainJoin: d.domainJoin,
        },
      }),
    onSuccess: (s) => client.setQueryData(['org', 'settings'], s),
  });
  if (!draft) return <section className={panel}>Loading</section>;
  const set = (patch: Partial<Settings>) => setDraft({ ...draft, ...patch });

  return (
    <form
      className={panel}
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(draft);
      }}
    >
      <div>
        <h2 className="text-lg font-medium">Privacy and data</h2>
        <p className="mt-1 text-[13px] text-fg-2">
          Shown to students where it matters, and applied to every evaluation of {draft.name}
        </p>
      </div>
      <label className={label} htmlFor="retention">
        Keep source code for (days after a run)
        <input
          id="retention"
          type="number"
          min={0}
          max={365}
          value={draft.sourceRetentionDays}
          onChange={(e) =>
            set({ sourceRetentionDays: Math.max(0, Math.min(365, Number(e.target.value) || 0)) })
          }
          className={`${field} w-32 tabular-nums`}
        />
        <span className="text-xs text-fg-3">
          0 removes it when the run ends. Reports, scores and short evidence stay until deleted
        </span>
      </label>
      <label className={label} htmlFor="grievance">
        Contact for student data questions
        <input
          id="grievance"
          value={draft.grievanceContact ?? ''}
          maxLength={300}
          onChange={(e) => set({ grievanceContact: e.target.value })}
          placeholder="Data protection officer, dpo@college.edu"
          className={field}
        />
      </label>
      <label className={label} htmlFor="basis">
        Lawful basis for processing student data
        <select
          id="basis"
          value={draft.lawfulBasis ?? ''}
          onChange={(e) =>
            set({ lawfulBasis: (e.target.value || null) as Settings['lawfulBasis'] })
          }
          className={field}
        >
          <option value="">Not recorded</option>
          {LAWFUL_BASES.map((b) => (
            <option key={b} value={b}>
              {BASIS_LABEL[b]}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-start gap-2 text-[13px]">
        <input
          type="checkbox"
          checked={draft.aiAllowed}
          onChange={(e) => set({ aiAllowed: e.target.checked })}
          className="mt-0.5 accent-[var(--bracket)]"
        />
        <span>
          Use AI for summaries, review and viva
          <span className="block text-xs text-fg-3">
            Off sends no student code or answers to an AI provider
          </span>
        </span>
      </label>
      <label className={label} htmlFor="domains">
        Google Workspace domains that may sign in
        <input
          id="domains"
          value={domains}
          onChange={(e) => setDomains(e.target.value)}
          placeholder="college.edu"
          spellCheck={false}
          className={`${field} font-mono text-xs`}
        />
      </label>
      <label className="flex items-start gap-2 text-[13px]">
        <input
          type="checkbox"
          checked={draft.domainJoin}
          onChange={(e) => set({ domainJoin: e.target.checked })}
          className="mt-0.5 accent-[var(--bracket)]"
        />
        <span>Let people from these domains join as evaluators without an invite</span>
      </label>
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {save.isPending ? 'Saving' : 'Save'}
        </Button>
        {save.isSuccess && <span className="text-[13px] text-fg-2">Saved</span>}
      </div>
      <ErrorLine error={save.error} />
    </form>
  );
}

function Erasure() {
  const [ref, setRef] = useState('');
  const erase = useMutation({
    mutationFn: () =>
      api<{ pseudonym: string; submissions: number; evaluations: number; accounts: number }>(
        '/org/erasure',
        { method: 'POST', body: { studentRef: ref.trim() } },
      ),
    onSuccess: () => setRef(''),
  });
  return (
    <form
      className={panel}
      onSubmit={(e) => {
        e.preventDefault();
        if (
          ref.trim() &&
          window.confirm(
            `Delete every submission, report and account for ${ref.trim()}? This can't be undone.`,
          )
        )
          erase.mutate();
      }}
    >
      <div>
        <h2 className="text-lg font-medium">Erasure request</h2>
        <p className="mt-1 text-[13px] text-fg-2">
          Deletes a student&apos;s submissions, reports and account. The audit log keeps a pseudonym
          instead of their name
        </p>
      </div>
      <label className={label} htmlFor="erase-ref">
        Student email or ID, as recorded on their submissions
        <input
          id="erase-ref"
          value={ref}
          onChange={(e) => setRef(e.target.value)}
          className={field}
        />
      </label>
      <div>
        <Button type="submit" disabled={ref.trim().length < 3 || erase.isPending}>
          Erase this student&apos;s data
        </Button>
      </div>
      {erase.data && (
        <p className="rounded-lg bg-raised px-3 py-2 text-[13px] text-fg-2">
          Deleted {erase.data.submissions} submissions and {erase.data.accounts} account. Audit
          entries now say {erase.data.pseudonym}
        </p>
      )}
      <ErrorLine error={erase.error} />
    </form>
  );
}

export function SettingsPage() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <header>
        <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em]">Settings</h1>
        <p className="mt-1 text-fg-2">Who can sign in, and how student data is handled</p>
      </header>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <People />
        <div className="grid gap-4">
          <OrgSettingsForm />
          <Erasure />
        </div>
      </div>
    </div>
  );
}
