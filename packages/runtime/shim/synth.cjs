'use strict';
/**
 * Safe stand-in values for environment variables, by key name and type.
 * Shared by the runner (values set before start) and the in-sandbox shim (keys read at runtime),
 * so both always produce the same value for the same key. No dependencies: runs on Node 16+.
 */
const crypto = require('crypto');

const PORTS = { backend: 5000, frontend: 3000, mock: 47999, harness: 47100 };
const MONGO_URL = 'mongodb://mongo:27017/codelens';
const KEY = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Name-only type guess (same rules as the static analyser's inferEnvType, minus usage). */
function inferType(key) {
  const k = key.toUpperCase();
  if (/MONGO|DATABASE_URL|DB_URI|DB_URL|DB_CONN/.test(k)) return 'mongo_uri';
  if (k === 'PORT' || k.endsWith('_PORT')) return 'port';
  if (/SECRET|PRIVATE|PASSWORD|PASSWD|PASS$|TOKEN|API_?KEY|_KEY$|SALT|CREDENTIAL/.test(k))
    return 'secret';
  if (/EMAIL|MAIL_FROM|MAIL_USER|SMTP_USER/.test(k)) return 'email';
  if (/URL|URI|HOST|ORIGIN|ENDPOINT|DOMAIN/.test(k)) return 'url';
  if (/^(IS|ENABLE|USE|DISABLE|ALLOW)_|DEBUG/.test(k)) return 'boolean';
  if (/TIMEOUT|LIMIT|COUNT|MAX|MIN|SIZE|ROUNDS|TTL/.test(k)) return 'number';
  return 'string';
}

/** Deterministic per (seed, key): re-runs of one evaluation get the same secrets. */
function hex(seed, key, length) {
  let out = '';
  for (let i = 0; out.length < length; i++)
    out += crypto
      .createHmac('sha256', String(seed))
      .update(key + ':' + i)
      .digest('hex');
  return out.slice(0, length);
}

function synthValue(key, type, opts) {
  const seed = (opts && opts.seed) || 'codelens';
  const k = key.toUpperCase();
  switch (type) {
    case 'mongo_uri':
      return MONGO_URL;
    case 'port':
      if (k === 'PORT' || /SERVER|BACKEND|API|APP/.test(k)) return String(PORTS.backend);
      if (/CLIENT|FRONTEND|REACT|VITE/.test(k)) return String(PORTS.frontend);
      if (/REDIS/.test(k)) return '6379';
      if (/MONGO|DB/.test(k)) return '27017';
      if (/SMTP|MAIL/.test(k)) return '587';
      return String(PORTS.backend);
    case 'secret':
      if (/STRIPE/.test(k) && /PUBLISHABLE|PUBLIC|PK/.test(k))
        return 'pk_test_' + hex(seed, key, 56);
      if (/STRIPE/.test(k)) return 'sk_test_' + hex(seed, key, 56);
      if (/OPENAI/.test(k)) return 'sk-' + hex(seed, key, 48);
      return hex(seed, key, 64);
    case 'email':
      return 'codelens@example.com';
    case 'url':
      if (/_HOST$|^HOST$|DOMAIN/.test(k)) return 'localhost';
      if (/REDIS/.test(k)) return 'redis://localhost:6379';
      if (/CLIENT|FRONTEND|ORIGIN|CORS|REACT|WEB/.test(k))
        return 'http://localhost:' + PORTS.frontend;
      return 'http://localhost:' + PORTS.backend;
    case 'boolean':
      return 'false';
    case 'number':
      if (/ROUNDS|SALT/.test(k)) return '10';
      if (/EXPIRE|TTL|TIMEOUT|AGE/.test(k)) return '3600';
      if (/LIMIT|MAX|SIZE/.test(k)) return '100';
      return '10';
    default:
      if (k === 'NODE_ENV') return 'development';
      if (/EXPIRE|EXPIRY|LIFETIME/.test(k)) return '1d';
      if (/REGION/.test(k)) return 'us-east-1';
      return 'codelens';
  }
}

module.exports = { PORTS, MONGO_URL, KEY, inferType, synthValue };
