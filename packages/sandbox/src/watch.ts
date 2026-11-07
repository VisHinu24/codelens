/** Parsing and summarising what the in-sandbox watcher (infra/sandbox/watch.cjs) recorded. */

export type WatchEvent =
  | {
      type: 'net' | 'dns';
      host: string;
      port?: number;
      script?: string;
      package?: string;
      time: string;
    }
  | { type: 'fs'; op: string; path: string; script?: string; package?: string; time: string }
  | { type: 'exec'; command: string; script?: string; package?: string; time: string };

export function parseWatchLog(text: string): WatchEvent[] {
  const out: WatchEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.type === 'string') out.push(e);
    } catch {
      /* a project could write junk here; ignore it */
    }
  }
  return out;
}

export type WatchSummary = {
  /** Hosts something tried to reach (other than the npm proxy and the sandbox's own services). */
  network: Array<{ host: string; count: number; scripts: string[] }>;
  /** Paths outside the project something tried to write. */
  files: Array<{ path: string; op: string; scripts: string[] }>;
  /** Download/remote tools started from scripts (curl, wget, nc, ...). */
  commands: Array<{ command: string; scripts: string[] }>;
};

const who = (e: { script?: string; package?: string }) =>
  [e.package, e.script].filter(Boolean).join(':') || 'unknown';

export function summariseWatch(events: WatchEvent[]): WatchSummary {
  const net = new Map<string, { count: number; scripts: Set<string> }>();
  const files = new Map<string, { op: string; scripts: Set<string> }>();
  const cmds = new Map<string, Set<string>>();
  for (const e of events) {
    if (e.type === 'net' || e.type === 'dns') {
      const n = net.get(e.host) ?? { count: 0, scripts: new Set() };
      n.count++;
      n.scripts.add(who(e));
      net.set(e.host, n);
    } else if (e.type === 'fs') {
      const f = files.get(e.path) ?? { op: e.op, scripts: new Set() };
      f.scripts.add(who(e));
      files.set(e.path, f);
    } else if (e.type === 'exec') {
      const c = cmds.get(e.command) ?? new Set();
      c.add(who(e));
      cmds.set(e.command, c);
    }
  }
  return {
    network: [...net].map(([host, v]) => ({ host, count: v.count, scripts: [...v.scripts] })),
    files: [...files]
      .slice(0, 100)
      .map(([path, v]) => ({ path, op: v.op, scripts: [...v.scripts] })),
    commands: [...cmds].slice(0, 50).map(([command, s]) => ({ command, scripts: [...s] })),
  };
}
