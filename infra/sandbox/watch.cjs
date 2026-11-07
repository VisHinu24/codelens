/*
 * CodeLens sandbox watcher. Preloaded into every Node process in the sandbox via
 * NODE_OPTIONS=--require, so it also sees `postinstall` scripts.
 *
 * It never blocks anything (the sandbox's network and read-only filesystem do that);
 * it only records attempts to reach other hosts, write outside the project, or run
 * download tools, so the report can flag them. Must never throw.
 */
'use strict';
(() => {
  const fs = require('fs');
  const path = require('path');
  const LOG = process.env.CODELENS_WATCH_LOG || '/tmp/.codelens-watch.log';
  const ALLOWED_HOSTS = new Set(
    [
      'localhost',
      '127.0.0.1',
      '::1',
      '0.0.0.0',
      'npm-proxy',
      'mongo',
      ...(process.env.CODELENS_ALLOWED_HOSTS || '').split(','),
    ].filter(Boolean),
  );
  const ALLOWED_PREFIXES = [
    '/work/src',
    '/work/.npm',
    '/work/.home',
    '/tmp',
    '/dev/null',
    '/dev/stdout',
    '/dev/stderr',
    '/dev/tty',
  ];
  const appendFileSync = fs.appendFileSync.bind(fs);
  let logged = 0;

  function record(event) {
    if (logged++ > 2000) return;
    try {
      event.time = new Date().toISOString();
      event.pid = process.pid;
      event.script = process.env.npm_lifecycle_event || undefined;
      event.package = process.env.npm_package_name || undefined;
      event.cwd = process.cwd();
      appendFileSync(LOG, JSON.stringify(event) + '\n');
    } catch (_) {
      /* never break the program */
    }
  }

  function outside(p) {
    try {
      if (typeof p !== 'string' && !(p instanceof URL) && !Buffer.isBuffer(p)) return false;
      const abs = path.resolve(String(p instanceof URL ? p.pathname : p));
      return !ALLOWED_PREFIXES.some((pre) => abs === pre || abs.startsWith(pre + '/'));
    } catch (_) {
      return false;
    }
  }

  // --- network ---
  try {
    const net = require('net');
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      try {
        // net.connect() calls socket.connect([options, cb]) with Node's normalised array.
        const a = Array.isArray(args[0]) ? args[0] : args;
        const o = a[0];
        const host =
          typeof o === 'object' && o
            ? o.host || (o.path ? null : 'localhost')
            : typeof a[1] === 'string'
              ? a[1]
              : 'localhost';
        const port = typeof o === 'object' && o ? o.port : o;
        if (host && !ALLOWED_HOSTS.has(String(host)))
          record({ type: 'net', host: String(host), port });
      } catch (_) {}
      return connect.apply(this, args);
    };
  } catch (_) {}

  try {
    const dns = require('dns');
    const wrap = (obj, name) => {
      const orig = obj[name];
      if (typeof orig !== 'function') return;
      obj[name] = function (host, ...rest) {
        try {
          if (typeof host === 'string' && !ALLOWED_HOSTS.has(host)) record({ type: 'dns', host });
        } catch (_) {}
        return orig.call(this, host, ...rest);
      };
    };
    wrap(dns, 'lookup');
    wrap(dns, 'resolve');
    if (dns.promises) {
      wrap(dns.promises, 'lookup');
      wrap(dns.promises, 'resolve');
    }
  } catch (_) {}

  // --- filesystem writes outside the project ---
  const WRITE_FNS = [
    'writeFile',
    'writeFileSync',
    'appendFile',
    'appendFileSync',
    'mkdir',
    'mkdirSync',
    'rm',
    'rmSync',
    'unlink',
    'unlinkSync',
    'rename',
    'renameSync',
    'copyFile',
    'copyFileSync',
    'symlink',
    'symlinkSync',
    'chmod',
    'chmodSync',
    'createWriteStream',
  ];
  const wrapFs = (obj, name) => {
    const orig = obj && obj[name];
    if (typeof orig !== 'function') return;
    obj[name] = function (p, ...rest) {
      try {
        // rename/copy/symlink: the destination is the second argument
        const target = /rename|copyFile|symlink/.test(name) ? rest[0] : p;
        if (target !== LOG && outside(target))
          record({ type: 'fs', op: name, path: String(target) });
      } catch (_) {}
      return orig.call(this, p, ...rest);
    };
  };
  for (const n of WRITE_FNS) wrapFs(fs, n);
  if (fs.promises) for (const n of WRITE_FNS) wrapFs(fs.promises, n);
  const open = fs.openSync;
  fs.openSync = function (p, flags, ...rest) {
    try {
      if (typeof flags === 'string' && /[wa+]/.test(flags) && p !== LOG && outside(p))
        record({ type: 'fs', op: 'open', path: String(p) });
    } catch (_) {}
    return open.call(this, p, flags, ...rest);
  };

  // --- download tools started from scripts ---
  try {
    const cp = require('child_process');
    const SUSPICIOUS = /\b(curl|wget|nc|ncat|netcat|socat|ssh|scp|ftp|telnet)\b/;
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
      const orig = cp[name];
      if (typeof orig !== 'function') continue;
      cp[name] = function (cmd, ...rest) {
        try {
          const text = [cmd, ...(Array.isArray(rest[0]) ? rest[0] : [])].join(' ');
          if (SUSPICIOUS.test(text)) record({ type: 'exec', command: text.slice(0, 300) });
        } catch (_) {}
        return orig.call(this, cmd, ...rest);
      };
    }
  } catch (_) {}
})();
