'use strict';
/**
 * Serves a built frontend (`dist/`, `build/`) when its dev server won't start. Unknown paths get
 * index.html (client-side routing); `/api/...` paths that aren't files are passed to the backend,
 * like the project's dev-server proxy would. No dependencies; Node 16+.
 *
 * Env: CODELENS_STATIC_DIR, CODELENS_STATIC_PORT, CODELENS_BACKEND_PORT (optional).
 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(process.env.CODELENS_STATIC_DIR || '.');
const PORT = Number(process.env.CODELENS_STATIC_PORT || 3000);
const BACKEND = Number(process.env.CODELENS_BACKEND_PORT || 0);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

function fileFor(urlPath) {
  let p;
  try {
    p = decodeURIComponent(urlPath.split('?')[0]);
  } catch (e) {
    return null;
  }
  const full = path.resolve(ROOT, '.' + path.posix.normalize('/' + p));
  if (full !== ROOT && !full.startsWith(ROOT + path.sep)) return null;
  try {
    const st = fs.statSync(full);
    if (st.isFile()) return full;
    if (st.isDirectory() && fs.existsSync(path.join(full, 'index.html')))
      return path.join(full, 'index.html');
  } catch (e) {}
  return null;
}

function proxy(req, res) {
  const up = http.request(
    { host: '127.0.0.1', port: BACKEND, method: req.method, path: req.url, headers: req.headers },
    (r) => {
      res.writeHead(r.statusCode || 502, r.headers);
      r.pipe(res);
    },
  );
  up.on('error', () => {
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('backend not reachable');
  });
  req.pipe(up);
}

http
  .createServer((req, res) => {
    const file = fileFor(req.url || '/');
    if (!file && BACKEND && /^\/api(\/|$)/.test(req.url || '')) return proxy(req, res);
    const target = file || path.join(ROOT, 'index.html');
    fs.readFile(target, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('not found');
      }
      res.writeHead(200, {
        'content-type': TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream',
      });
      res.end(data);
    });
  })
  .listen(PORT, '0.0.0.0');
