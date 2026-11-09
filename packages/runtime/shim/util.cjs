'use strict';
/**
 * Helpers shared by the in-sandbox scripts (seed.cjs, api-runner.cjs). Plain CommonJS, no
 * dependencies, Node 14+. Copied into the sandbox with the rest of the shim folder.
 */
const path = require('path');
const Module = require('module');

/** Error message, cut to a length that fits in a result file. */
const short = (e) => String((e && e.message) || e).slice(0, 300);

/** Rejects with "<what> timed out" if `p` hasn't settled after `ms`. */
const timeout = (p, ms, what) =>
  Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error(what + ' timed out')), ms)),
  ]);

/** `require` that resolves from the project folder, so the project's own packages are used. */
const projectRequireFrom = (cwd) => Module.createRequire(path.join(cwd, 'noop.js'));

const tryRequire = (req, name) => {
  try {
    return req(name);
  } catch (e) {
    return null;
  }
};

/** The project's MongoDB driver: `mongodb` itself, else the one mongoose depends on. */
function mongoDriver(req) {
  const direct = tryRequire(req, 'mongodb');
  if (direct) return direct;
  try {
    return Module.createRequire(req.resolve('mongoose'))('mongodb');
  } catch (e) {
    // fall through
  }
  const mongoose = tryRequire(req, 'mongoose');
  return (mongoose && mongoose.mongo) || null;
}

/**
 * What kind of text a field holds, from its name alone. Both the seeder and the API runner
 * map these kinds to values (each in its own style: indexed seed values vs. unique API values).
 */
function textKind(name) {
  const n = String(name || '').toLowerCase();
  if (/e-?mail/.test(n)) return 'email';
  if (/password|passwd|pwd/.test(n)) return 'password';
  if (/phone|mobile|contact|tel/.test(n)) return 'phone';
  if (/url|image|img|avatar|photo|picture|thumbnail|logo|banner|cover|link|src/.test(n))
    return 'url';
  if (/username|handle|login/.test(n)) return 'username';
  if (/slug/.test(n)) return 'slug';
  if (/role/.test(n)) return 'role';
  if (/color|colour/.test(n)) return 'color';
  if (/zip|pin|postal/.test(n)) return 'zip';
  return null;
}

module.exports = { short, timeout, projectRequireFrom, tryRequire, mongoDriver, textKind };
