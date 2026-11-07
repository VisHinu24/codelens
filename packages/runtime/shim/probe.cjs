'use strict';
/**
 * Waits until the started app answers HTTP, exits, or the time runs out. Prints one JSON line:
 *   {"state":"up","port":5000,"status":200,"ms":2300} | {"state":"exited","code":1} | {"state":"timeout"}
 *
 * Ports come from the shim's `listen` log; common ports are tried too after a while, in case the
 * server starts in a way the shim can't see. Runs without the shim (NODE_OPTIONS is cleared).
 */
const fs = require('fs');
const http = require('http');

const SHIM_LOG = process.env.CODELENS_SHIM_LOG || '/tmp/.codelens-shim.log';
const EXIT_FILE = process.env.CODELENS_EXIT_FILE;
const TIMEOUT = Number(process.env.CODELENS_PROBE_TIMEOUT || 45000);
const IGNORE = new Set(
  String(process.env.CODELENS_PROBE_IGNORE || '')
    .split(',')
    .filter(Boolean)
    .map(Number),
);
const SINCE = Number(process.env.CODELENS_PROBE_SINCE || 0);
const FALLBACK = [Number(process.env.PORT) || 5000, 5000, 3000, 8000, 8080, 4000, 3001, 5001];
const started = Date.now();

function listenPorts() {
  const ports = [];
  let text = '';
  try {
    text = fs.readFileSync(SHIM_LOG, 'utf8');
  } catch (e) {
    return ports;
  }
  for (const line of text.split('\n')) {
    if (!line.includes('"listen"')) continue;
    try {
      const e = JSON.parse(line);
      if (
        e.ev === 'listen' &&
        e.t >= SINCE &&
        e.port &&
        !IGNORE.has(e.port) &&
        !ports.includes(e.port)
      )
        ports.push(e.port);
    } catch (e) {}
  }
  return ports;
}

function tryHttp(host, port) {
  return new Promise((resolve) => {
    let connected = false;
    const req = http.get({ host: host, port: port, path: '/', timeout: 5000 }, (res) => {
      res.resume();
      resolve({ connected: true, status: res.statusCode });
    });
    req.on('socket', (s) => s.on('connect', () => (connected = true)));
    req.on('timeout', () => {
      req.destroy();
      resolve({ connected: connected, status: null });
    });
    req.on('error', () => resolve({ connected: connected, status: null }));
  });
}

function done(result) {
  process.stdout.write(JSON.stringify(Object.assign(result, { ms: Date.now() - started })) + '\n');
  process.exit(0);
}

(async () => {
  for (;;) {
    const ports = listenPorts();
    if (Date.now() - started > 10000)
      for (const p of FALLBACK) if (!ports.includes(p) && !IGNORE.has(p)) ports.push(p);
    for (const port of ports) {
      for (const host of ['127.0.0.1', '::1']) {
        const r = await tryHttp(host, port);
        if (r.connected) return done({ state: 'up', port: port, status: r.status });
      }
    }
    if (EXIT_FILE && fs.existsSync(EXIT_FILE)) {
      const code = Number(fs.readFileSync(EXIT_FILE, 'utf8').trim());
      return done({ state: 'exited', code: Number.isFinite(code) ? code : null });
    }
    if (Date.now() - started > TIMEOUT) return done({ state: 'timeout' });
    await new Promise((r) => setTimeout(r, 500));
  }
})();
