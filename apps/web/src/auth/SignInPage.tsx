/**
 * Sign-in. Google is the only way in production. Development also lists existing users to
 * sign in as, so local runs need no Google setup.
 */
import { SIGN_IN_ERRORS, type AuthOptions } from '@codelens/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { buttonClass } from '../ui/Button';
import { useAuth } from './useAuth';

type DevUser = { email: string; name: string | null; role: string; org: string };

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.6 12.3c0-.8-.1-1.5-.2-2.3H12v4.3h6a5 5 0 0 1-2.2 3.4v2.8h3.6c2-1.9 3.2-4.7 3.2-8.2z"
      />
      <path
        fill="#34A853"
        d="M12 23c3 0 5.5-1 7.3-2.7l-3.6-2.8c-1 .7-2.2 1.1-3.7 1.1-2.9 0-5.3-1.9-6.2-4.5H2.1v2.9A11 11 0 0 0 12 23z"
      />
      <path fill="#FBBC05" d="M5.8 14.1a6.6 6.6 0 0 1 0-4.2V7H2.1a11 11 0 0 0 0 9.9l3.7-2.8z" />
      <path
        fill="#EA4335"
        d="M12 5.4c1.6 0 3.1.6 4.2 1.7l3.2-3.2A11 11 0 0 0 2.1 7l3.7 2.9C6.7 7.3 9.1 5.4 12 5.4z"
      />
    </svg>
  );
}

export function SignInPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const me = useAuth();
  const [busy, setBusy] = useState<string | null>(null);
  const options = useQuery({
    queryKey: ['auth-options'],
    queryFn: () => api<AuthOptions>('/auth/options'),
  });
  const devUsers = useQuery({
    queryKey: ['dev-users'],
    queryFn: () => api<{ users: DevUser[] }>('/auth/dev-users'),
    enabled: !!options.data?.devLogin,
  });
  const next = params.get('next')?.startsWith('/') ? params.get('next')! : '/';
  const error = params.get('error');

  if (me.data) return <Navigate to={next} replace />;

  async function devLogin(email: string) {
    setBusy(email);
    try {
      await api('/auth/dev-login', { method: 'POST', body: { email } });
      await client.invalidateQueries({ queryKey: ['me'] });
      navigate(next, { replace: true });
    } finally {
      setBusy(null);
    }
  }

  return (
    <main className="grid min-h-screen place-items-center bg-bg px-4 py-12">
      <div className="grid w-full max-w-[400px] gap-6">
        <div className="flex items-center gap-2 text-[17px] font-medium">
          <svg viewBox="0 0 24 24" fill="none" className="size-[22px]" aria-hidden="true">
            <path
              d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5"
              stroke="currentColor"
              strokeWidth="2"
            />
            <circle cx="12" cy="12" r="3.5" fill="#C6F432" />
          </svg>
          CodeLens
        </div>
        <div>
          <h1 className="text-[30px] leading-9 font-medium tracking-[-0.01em]">Sign in</h1>
          <p className="mt-1 text-fg-2">Use the Google account your college invited</p>
        </div>

        {error && (
          <p role="alert" className="rounded-lg bg-invert px-4 py-3 text-on-invert">
            {SIGN_IN_ERRORS[error] ?? SIGN_IN_ERRORS.google}
          </p>
        )}

        {options.data?.google ? (
          <a href="/api/auth/google" className={buttonClass('primary', 'h-11 w-full')}>
            <GoogleMark />
            Continue with Google
          </a>
        ) : (
          options.data && (
            <p className="rounded-lg bg-raised px-4 py-3 text-[13px] text-fg-2">
              Google sign-in is not set up on this server. Set GOOGLE_CLIENT_ID and
              GOOGLE_CLIENT_SECRET in .env
            </p>
          )
        )}

        {options.data?.devLogin && (
          <section className="grid gap-2 rounded-xl bg-surface p-4 ring-1 ring-line ring-inset">
            <h2 className="font-medium">
              Development login{' '}
              <span className="ml-1 rounded bg-raised px-1.5 py-0.5 font-mono text-xs font-normal text-fg-3">
                not in production
              </span>
            </h2>
            <ul className="grid">
              {devUsers.data?.users.map((u) => (
                <li key={u.email} className="border-t border-line first:border-t-0">
                  <button
                    type="button"
                    disabled={!!busy}
                    onClick={() => void devLogin(u.email)}
                    className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-lg px-2 py-2.5 text-left transition-colors duration-150 hover:bg-raised disabled:opacity-40"
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{u.name ?? u.email}</span>
                      <span className="block truncate font-mono text-xs text-fg-3">
                        {u.email} · {u.org}
                      </span>
                    </span>
                    <span className="text-[13px] text-fg-2">
                      {busy === u.email ? 'Signing in' : u.role}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </main>
  );
}
