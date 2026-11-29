import type { UserRoleName } from '@codelens/shared';
import { useQueryClient } from '@tanstack/react-query';
import {
  FileText,
  List,
  LogOut,
  Menu,
  Moon,
  Plug,
  Plus,
  ScrollText,
  Settings,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Navigate, NavLink, Outlet, useLocation } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth/useAuth';

type Theme = 'dark' | 'light';
const THEME_KEY = 'codelens-theme';

function initialTheme(): Theme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

const STAFF: UserRoleName[] = ['admin', 'evaluator'];
const NAV = [
  {
    to: '/my-reports',
    label: 'My reports',
    icon: FileText,
    end: false,
    roles: ['student'] as UserRoleName[],
  },
  { to: '/evaluations/new', label: 'New evaluation', icon: Plus, end: true, roles: STAFF },
  { to: '/evaluations', label: 'Evaluations', icon: List, end: false, roles: STAFF },
  { to: '/cohorts', label: 'Cohorts', icon: Users, end: false, roles: STAFF },
  {
    to: '/integrations',
    label: 'Grades and webhooks',
    icon: Plug,
    end: true,
    roles: ['admin'] as UserRoleName[],
  },
  { to: '/audit', label: 'Audit log', icon: ScrollText, end: true, roles: STAFF },
  {
    to: '/settings',
    label: 'Settings',
    icon: Settings,
    end: true,
    roles: ['admin'] as UserRoleName[],
  },
];

function Logo() {
  return (
    <div className="flex h-9 items-center gap-2 px-2 text-[17px] font-medium">
      <svg viewBox="0 0 24 24" fill="none" className="size-[22px]" aria-hidden="true">
        <path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5" stroke="#fff" strokeWidth="2" />
        <circle cx="12" cy="12" r="3.5" fill="#C6F432" />
      </svg>
      CodeLens
    </div>
  );
}

export function AppShell() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [open, setOpen] = useState(false);
  const { pathname, search } = useLocation();
  const me = useAuth();
  const client = useQueryClient();

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Private windows can refuse storage; the theme still applies for this visit.
    }
  }, [theme]);

  // "New evaluation" lives under /evaluations, so it must not also light up "Evaluations".
  const isNew = pathname === '/evaluations/new';

  if (me.isPending) return <div className="min-h-screen bg-bg" />;
  if (!me.data) {
    return <Navigate to={`/sign-in?next=${encodeURIComponent(pathname + search)}`} replace />;
  }
  const user = me.data;

  async function signOut() {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    client.clear();
    window.location.assign('/sign-in');
  }

  return (
    <div className="min-h-screen md:grid md:grid-cols-[256px_minmax(0,1fr)]">
      <aside
        aria-label="Main menu"
        className="sticky top-0 z-30 flex flex-wrap items-center justify-between border-b border-side-line bg-side px-4 py-2 text-side-fg md:h-screen md:flex-col md:flex-nowrap md:items-stretch md:justify-start md:border-r md:border-b-0 md:px-3 md:py-4"
      >
        <Logo />
        <button
          type="button"
          className="inline-flex size-9 items-center justify-center rounded-lg bg-side-raised md:hidden"
          aria-label={open ? 'Close menu' : 'Open menu'}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? <X size={16} strokeWidth={1.5} /> : <Menu size={16} strokeWidth={1.5} />}
        </button>
        <div className={`${open ? 'flex' : 'hidden'} basis-full flex-col pb-2 md:flex md:flex-1`}>
          <div className="mt-5 mb-2 px-2 text-xs text-side-fg-2">
            {user.role === 'student' ? 'Your work' : 'Evaluate'}
          </div>
          <nav className="grid gap-0.5">
            {NAV.filter((n) => n.roles.includes(user.role)).map(
              ({ to, label, icon: Icon, end }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={end}
                  className={({ isActive }) => {
                    const active = isActive && !(to === '/evaluations' && isNew);
                    return `flex h-9 items-center gap-2.5 rounded-lg px-2 transition-colors duration-150 ${
                      active
                        ? 'bg-side-raised text-side-fg shadow-[inset_0_1px_0_rgb(255_255_255/0.1)] [&>svg]:text-[#c6f432]'
                        : 'text-side-fg-2 hover:bg-side-raised hover:text-side-fg'
                    }`;
                  }}
                >
                  <Icon size={16} strokeWidth={1.5} />
                  {label}
                </NavLink>
              ),
            )}
          </nav>
          <div className="mt-4 flex items-center gap-2 border-t border-side-line px-2 pt-3 md:mt-auto">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px]">{user.name ?? user.email}</div>
              <div className="truncate text-xs text-side-fg-2">
                {user.role} · {user.orgName}
              </div>
            </div>
            <button
              type="button"
              aria-label="Sign out"
              title="Sign out"
              onClick={() => void signOut()}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-side-fg-2 transition-colors duration-150 hover:bg-side-raised hover:text-side-fg"
            >
              <LogOut size={16} strokeWidth={1.5} />
            </button>
          </div>
          <div
            role="group"
            aria-label="Theme"
            className="mt-3 grid grid-cols-2 gap-0.5 rounded-lg bg-side-raised p-0.5"
          >
            {(
              [
                ['dark', 'Midnight', Moon],
                ['light', 'White', Sun],
              ] as const
            ).map(([value, label, Icon]) => (
              <button
                key={value}
                type="button"
                aria-pressed={theme === value}
                onClick={() => setTheme(value)}
                className={`flex h-7 items-center justify-center gap-1.5 rounded-md text-[13px] transition-colors duration-150 ${
                  theme === value ? 'bg-white text-[#0b0b0c]' : 'text-side-fg-2'
                }`}
              >
                <Icon size={14} strokeWidth={1.5} />
                {label}
              </button>
            ))}
          </div>
        </div>
      </aside>
      <main className="min-w-0 px-[max(16px,env(safe-area-inset-right))] pt-5 pb-12 md:px-8 md:pt-6 md:pb-16">
        <div className="mx-auto max-w-[1320px]">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
