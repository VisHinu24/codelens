'use strict';
/**
 * Waits until the started app answers HTTP, exits, or the time runs out. Prints one JSON line:
 *   {"state":"up","port":5000,"status":200,"html":false,"source":"listen","ms":2300}
 *   {"state":"exited","code":1} | {"state":"timeout"}
 *
 * Where ports come from, in order:
 *   listen    the shim's `listen` log (the server really bound it)
 *   log       "listening on port 5000" / "http://localhost:5173" in the app's own output
 *   code      ports found in the project's code (passed in by the runner)
 *   fallback  common ports, after 10 s, in case the server starts in a way none of the above see
 *
 * HTML mode (frontends): "up" only once `GET /` returns an HTML page; a dev server that is still
 * compiling may hold the request, so each request may take up to 60 s. If the server answered but
 * never with HTML, the last answer is reported with "html": false.
 *
 * Runs without the shim (NODE_OPTIONS is cleared).
 */
const fs = require('fs');
const http = require('http');

const env = process.env;
const SHIM_LOG = env.CODELENS_SHIM_LOG || '/tmp/.codelens-shim.log';
const APP_LOG = env.CODELENS_PROBE_APPLOG;
const EXIT_FILE = env.CODELENS_EXIT_FILE;
const TIMEOUT = Number(env.CODELENS_PROBE_TIMEOUT || 45000);
const HTML = env.CODELENS_PROBE_HTML === '1';
/** Re-checks: only the given ports, no log scanning or guessing. */
const ONLY = env.CODELENS_PROBE_ONLY === '1';
const list = (s) =>
  String(s || '')
    .split(',')
    .filter(Boolean)
    .map(Number)
    .filter((n) => n > 0 && n < 65536);
const IGNORE = new Set(list(env.CODELENS_PROBE_IGNORE).concat([27017]));
const CODE_PORTS = list(env.CODELENS_PROBE_PORTS);
const FALLBACK = env.CODELENS_PROBE_FALLBACK
  ? list(env.CODELENS_PROBE_FALLBACK)
  : [Number(env.PORT) || 5000, 5000, 3000, 8000, 8080, 4000, 3001, 5001];
const REQUEST_MS = HTML ? 60000 : 5000;
const started = Date.now();

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    return '';
  }
}

function listenPorts() {
  const ports = [];
  for (const line of read(SHIM_LOG).split('\n')) {
    if (!line.includes('"listen"')) continue;
    try {
      const e = JSON.parse(line);
      if (e.ev === 'listen' && e.port && !ports.includes(e.port)) ports.push(e.port);
    } catch (e) {}
  }
  return ports;
}

/** "Server running on port 5000", "Local: http://localhost:5173/", "PORT: 8080". */
const LOG_PORT =
  /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})\b|\bport\b[^\d\n]{0,12}?(\d{2,5})\b/gi;
function logPorts() {
  if (!APP_LOG) return [];
  const text = read(APP_LOG)
    .slice(-200000)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*m/g, '');
  const ports = [];
  let m;
  while ((m = LOG_PORT.exec(text))) {
    const p = Number(m[1] || m[2]);
    if (p >= 80 && p < 65536 && !ports.includes(p)) ports.push(p);
  }
  return ports;
}

const looksHtml = (body) =>
  /<(!doctype html|html[\s>]|head[\s>]|body[\s>]|div id=["']?root)/i.test(body);

function tryHttp(host, port) {
  return new Promise((resolve) => {
    let connected = false;
    const req = http.get(
      {
        host: host,
        port: port,
        path: '/',
        timeout: REQUEST_MS,
        headers: { accept: 'text/html,application/json;q=0.9,*/*;q=0.8' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          if (body.length < 65536) body += c;
        });
        const end = () =>
          resolve({ connected: true, status: res.statusCode, html: looksHtml(body) });
        res.on('end', end);
        res.on('error', end);
      },
    );
    req.on('socket', (s) => s.on('connect', () => (connected = true)));
    req.on('timeout', () => {
      req.destroy();
      resolve({ connected: connected, status: null, html: false });
    });
    req.on('error', () => resolve({ connected: connected, status: null, html: false }));
  });
}

function done(result) {
  process.stdout.write(JSON.stringify(Object.assign(result, { ms: Date.now() - started })) + '\n');
  process.exit(0);
}

(async () => {
  let lastAnswer = null;
  for (;;) {
    const candidates = [];
    const add = (ports, source) => {
      for (const p of ports)
        if (!IGNORE.has(p) && !candidates.some((c) => c.port === p))
          candidates.push({ port: p, source: source });
    };
    if (!ONLY) {
      add(listenPorts(), 'listen');
      add(logPorts(), 'log');
    }
    add(CODE_PORTS, 'code');
    if (!ONLY && Date.now() - started > 10000) add(FALLBACK, 'fallback');
    for (const c of candidates) {
      for (const host of ['127.0.0.1', '::1']) {
        const r = await tryHttp(host, c.port);
        if (!r.connected) continue;
        const answer = {
          state: 'up',
          port: c.port,
          status: r.status,
          html: r.html,
          source: c.source,
        };
        if (!HTML || (r.html && r.status !== null && r.status < 400)) return done(answer);
        if (r.status !== null) lastAnswer = answer;
        break;
      }
    }
    if (EXIT_FILE && fs.existsSync(EXIT_FILE)) {
      const code = Number(read(EXIT_FILE).trim());
      return done({ state: 'exited', code: Number.isFinite(code) ? code : null });
    }
    if (Date.now() - started > TIMEOUT) return done(lastAnswer || { state: 'timeout' });
    await new Promise((r) => setTimeout(r, 500));
  }
})();
