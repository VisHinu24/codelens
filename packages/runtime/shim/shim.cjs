'use strict';
/**
 * codelens-shim: preloaded into every Node process of the project (`node --require`).
 * Makes a project start without a `.env`:
 *   - process.env is wrapped so a missing key the project reads gets a typed stand-in (logged)
 *   - mongoose.connect / MongoClient are pointed at the sandbox MongoDB, whatever URI is passed
 *   - (guarded) outbound HTTP(S) and fetch go to a local mock server; nodemailer sends are faked
 *   - (guarded) process.exit() during startup is blocked and logged
 *   - (harness) every Express app created is captured so routes can be served in-process
 *   - node-config `config.get()` of a property no config file defines gets a typed stand-in
 *   - every server `listen` is logged so the runner knows which port to probe
 *
 * Mode `frontend` (dev servers, builds): env stand-ins and the listen log only.
 *
 * Config (env): CODELENS_SHIM_MODE boot|guarded|harness|frontend, CODELENS_SHIM_LOG, CODELENS_SHIM_SEED,
 * CODELENS_MOCK_PORT, CODELENS_STARTUP_MS, CODELENS_PRIVATE_KEYS (evaluator keys: never logged).
 * Runs on Node 16-22, no dependencies, and never throws into the project.
 */
if (global.__codelensShim) return;
global.__codelensShim = true;
// Package managers themselves (npm run, npx, yarn, pnpm) are left alone: wrapping their
// process.env breaks them. The scripts they start load the shim through NODE_OPTIONS.
if (
  /[\\/](npm|npx|yarn|yarnpkg|pnpm|pnpx|corepack)(-cli)?(\.c?js)?$|[\\/]node_modules[\\/](npm|yarn|pnpm|corepack)[\\/]/.test(
    String(process.argv[1] || ''),
  )
)
  return;

const fs = require('fs');
const path = require('path');
const Module = require('module');
const net = require('net');
const http = require('http');
const https = require('https');
const { KEY, MONGO_URL, inferType, synthValue } = require('./synth.cjs');

const env0 = process.env;
const MODE = env0.CODELENS_SHIM_MODE || 'boot';
const GUARDED = MODE === 'guarded' || MODE === 'harness';
const HARNESS = MODE === 'harness';
const LOG = env0.CODELENS_SHIM_LOG || '/tmp/.codelens-shim.log';
const SEED = env0.CODELENS_SHIM_SEED || 'codelens';
const MOCK_PORT = Number(env0.CODELENS_MOCK_PORT || 47999);
const STARTUP_UNTIL = Date.now() + Number(env0.CODELENS_STARTUP_MS || 30000);
const PRIVATE_KEYS = (env0.CODELENS_PRIVATE_KEYS || '').split(',').filter(Boolean);
const SELF = __filename;

function log(ev, data) {
  try {
    fs.appendFileSync(
      LOG,
      JSON.stringify(Object.assign({ t: Date.now(), pid: process.pid, ev: ev }, data)) + '\n',
    );
  } catch (e) {}
}

/** True when the code reading a value is the project's own (not a dependency or Node itself). */
function calledFromProject() {
  const lines = String(new Error().stack || '')
    .split('\n')
    .slice(1);
  for (const line of lines) {
    if (line.includes(SELF) || line.includes('synth.cjs')) continue;
    return !/node_modules|node:internal|\(internal\/|\(node:|at <anonymous>$/.test(line.trim());
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// 1. process.env: typed defaults for keys the project reads but nobody set.

// Keys that describe the machine or a hosting platform: inventing them changes behaviour.
const NEVER_SYNTH =
  /^(NODE_|NPM_|npm_|YARN_|COREPACK_|CODELENS_|FORCE_COLOR$|NO_COLOR$|DEBUG|TERM|CI$|HOME$|PATH$|PWD$|TZ$|LANG$|LC_|HTTPS?_PROXY$|NO_PROXY$|SSL_|OPENSSL_|UV_|TMPDIR$|TEMP$|TMP$|SHELL$|USER$|LOGNAME$|HOSTNAME$|VERCEL|NETLIFY|HEROKU|DYNO$|RENDER|RAILWAY|FLY_|K_SERVICE$|FUNCTION_|AWS_LAMBDA|LAMBDA_|WEBSITE_|KUBERNETES|DOCKER|CODESPACE|GITPOD|REPL_|JEST|VITEST|MOCHA|TEST$|TS_NODE|SERVERLESS|IS_OFFLINE$|NOW_)/;

try {
  const proxy = new Proxy(env0, {
    get(target, prop) {
      if (
        typeof prop === 'string' &&
        !(prop in target) &&
        KEY.test(prop) &&
        !NEVER_SYNTH.test(prop) &&
        calledFromProject()
      ) {
        const type = inferType(prop);
        const value = synthValue(prop, type, { seed: SEED });
        target[prop] = value;
        log('env', { key: prop, type: type, value: value });
      }
      return target[prop];
    },
    // Without these, writes go through the proxy as a bare { value } descriptor, which Node's
    // env object rejects ("only accepts a configurable, writable, and enumerable data descriptor").
    // CRA/webpack builds do `process.env.NODE_ENV = ...` first thing.
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
    defineProperty(target, prop, desc) {
      if ('value' in desc) target[prop] = desc.value;
      else Object.defineProperty(target, prop, desc);
      return true;
    },
    deleteProperty(target, prop) {
      delete target[prop];
      return true;
    },
  });
  process.env = proxy;
} catch (e) {
  log('shim_error', { part: 'env', message: String(e && e.message) });
}

// ---------------------------------------------------------------------------------------------
// 2. MongoDB: every connection goes to the sandbox database.

function describeUri(uri) {
  if (typeof uri !== 'string') return '(none)';
  for (const k of PRIVATE_KEYS) if (env0[k] === uri) return '(evaluator-supplied ' + k + ')';
  return uri.replace(/\/\/[^@/]*@/, '//***@').replace(/\?.*$/, '');
}

function redirectUri(uri) {
  if (typeof uri === 'string' && uri.startsWith(MONGO_URL.replace(/\/[^/]*$/, '/'))) return uri;
  let db = 'codelens';
  const m = typeof uri === 'string' && uri.match(/^mongodb(?:\+srv)?:\/\/[^/]*\/([^?]+)/);
  if (m) {
    const clean = decodeURIComponent(m[1]).replace(/[^\w-]/g, '');
    if (clean) db = clean.slice(0, 60);
  }
  const target = MONGO_URL.replace(/\/[^/]*$/, '/' + db);
  log('mongo_redirect', { from: describeUri(uri), to: target });
  return target;
}

const DROP_OPTS = [
  'tls',
  'ssl',
  'tlsCAFile',
  'tlsCertificateKeyFile',
  'tlsAllowInvalidCertificates',
  'sslCA',
  'sslKey',
  'sslCert',
  'sslValidate',
  'auth',
  'authSource',
  'authMechanism',
  'replicaSet',
  'directConnection',
  'loadBalanced',
  'srvServiceName',
  'srvMaxHosts',
  'user',
  'pass',
  'proxyHost',
  'proxyPort',
];
function cleanOpts(opts) {
  if (!opts || typeof opts !== 'object') return opts;
  const copy = Object.assign({}, opts);
  for (const k of DROP_OPTS) delete copy[k];
  return copy;
}

function patchMongodb(mod) {
  const MC = mod && mod.MongoClient;
  if (typeof MC !== 'function' || MC.__codelens) return;
  class CodelensMongoClient extends MC {
    constructor(url, options) {
      super(redirectUri(url), cleanOpts(options));
    }
  }
  Object.defineProperty(CodelensMongoClient, '__codelens', { value: true });
  Object.defineProperty(CodelensMongoClient, 'name', { value: 'MongoClient' });
  // 3.x calls `new MongoClient()` on the original class inside connect(): redirect the args too.
  CodelensMongoClient.connect = function (url) {
    const args = Array.prototype.slice.call(arguments, 1);
    if (args[0] && typeof args[0] === 'object') args[0] = cleanOpts(args[0]);
    return MC.connect.apply(MC, [redirectUri(url)].concat(args));
  };
  let installed = false;
  const d = Object.getOwnPropertyDescriptor(mod, 'MongoClient');
  if (d && (d.writable || d.set)) {
    try {
      mod.MongoClient = CodelensMongoClient;
      installed = mod.MongoClient === CodelensMongoClient;
    } catch (e) {}
  }
  if (!installed) {
    // 4.x+ re-exports through getters; replace it where it's defined (lib/mongo_client.js).
    for (const file of Object.keys(require.cache)) {
      if (!/[\\/]mongodb[\\/]lib[\\/]mongo_client\.js$/.test(file)) continue;
      const exp = require.cache[file] && require.cache[file].exports;
      if (exp && exp.MongoClient === MC) {
        try {
          exp.MongoClient = CodelensMongoClient;
        } catch (e) {}
      }
    }
    installed = mod.MongoClient === CodelensMongoClient;
  }
  log('mongo_patch', { client: installed ? 'patched' : 'not patched' });
}

function patchMongoose(mongoose) {
  const proto = mongoose && mongoose.Mongoose && mongoose.Mongoose.prototype;
  if (!proto || proto.__codelens) return;
  Object.defineProperty(proto, '__codelens', { value: true });
  for (const name of ['connect', 'createConnection']) {
    const orig = proto[name];
    if (typeof orig !== 'function') continue;
    proto[name] = function () {
      const args = Array.prototype.slice.call(arguments);
      if (typeof args[0] === 'string' || (args.length && args[0] == null) || !args.length) {
        args[0] = redirectUri(args[0]);
        if (args[1] && typeof args[1] === 'object') args[1] = cleanOpts(args[1]);
      }
      return orig.apply(this, args);
    };
  }
  // Defaults already bound on the instance (mongoose.connect is sometimes an own property).
  for (const name of ['connect', 'createConnection']) {
    if (Object.prototype.hasOwnProperty.call(mongoose, name))
      mongoose[name] = proto[name].bind(mongoose);
  }
}

// ---------------------------------------------------------------------------------------------
// 3. (guarded) third-party services: canned success from the local mock server.

const LOCAL_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1?|\[::1?\]|mongo|npm-proxy|10\.\d+\.\d+\.\d+|sandbox)$/i;

function targetOf(proto, args) {
  let url;
  let options = {};
  const first = args[0];
  if (typeof first === 'string' || (first && typeof first.href === 'string' && first.protocol)) {
    url = new URL(String(first.href || first));
    if (args[1] && typeof args[1] === 'object') options = args[1];
  } else if (first && typeof first === 'object') {
    options = first;
    const host = options.hostname || options.host || 'localhost';
    const port = options.port ? ':' + options.port : '';
    url = new URL(
      (options.protocol || proto) +
        '//' +
        String(host).replace(/:\d+$/, '') +
        port +
        (options.path || '/'),
    );
  } else return null;
  const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : undefined;
  return { url: url, options: options, cb: cb };
}

if (GUARDED) {
  const httpRequest = http.request;
  const patch = (mod, proto) => {
    const orig = mod.request;
    mod.request = function () {
      let t;
      try {
        t = targetOf(proto, Array.prototype.slice.call(arguments));
      } catch (e) {}
      if (!t || LOCAL_HOST.test(t.url.hostname)) return orig.apply(this, arguments);
      const headers = Object.assign({}, t.options.headers, {
        'x-codelens-host': t.url.host,
        'x-codelens-proto': t.url.protocol,
      });
      return httpRequest(
        {
          method: t.options.method || 'GET',
          host: '127.0.0.1',
          port: MOCK_PORT,
          path: t.url.pathname + t.url.search,
          headers: headers,
          timeout: t.options.timeout,
        },
        t.cb,
      );
    };
    mod.get = function () {
      const req = mod.request.apply(this, arguments);
      req.end();
      return req;
    };
  };
  patch(http, 'http:');
  patch(https, 'https:');

  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch;
    globalThis.fetch = function (input, init) {
      try {
        const href =
          typeof input === 'string'
            ? input
            : input && (input.href || (input.url && String(input.url)));
        const url = new URL(href);
        if (/^https?:$/.test(url.protocol) && !LOCAL_HOST.test(url.hostname)) {
          const to = 'http://127.0.0.1:' + MOCK_PORT + url.pathname + url.search;
          if (
            input &&
            typeof input === 'object' &&
            typeof input.clone === 'function' &&
            input.method
          ) {
            const req = new Request(to, input);
            req.headers.set('x-codelens-host', url.host);
            req.headers.set('x-codelens-proto', url.protocol);
            return origFetch(req, init);
          }
          const headers = new Headers((init && init.headers) || undefined);
          headers.set('x-codelens-host', url.host);
          headers.set('x-codelens-proto', url.protocol);
          return origFetch(to, Object.assign({}, init, { headers: headers }));
        }
      } catch (e) {}
      return origFetch.apply(this, arguments);
    };
  }
}

function patchNodemailer(nodemailer) {
  if (!nodemailer || typeof nodemailer.createTransport !== 'function' || nodemailer.__codelens)
    return;
  Object.defineProperty(nodemailer, '__codelens', { value: true });
  const orig = nodemailer.createTransport;
  nodemailer.createTransport = function () {
    const transport = orig.apply(this, arguments);
    let n = 0;
    transport.sendMail = function (mail, cb) {
      const to = [].concat((mail && mail.to) || []);
      log('mock', { service: 'smtp', method: 'sendMail', recipients: to.length });
      const info = {
        messageId: '<codelens-' + process.pid + '-' + ++n + '@example.com>',
        accepted: to,
        rejected: [],
        response: '250 OK (mocked by CodeLens)',
        envelope: { from: (mail && mail.from) || '', to: to },
      };
      if (typeof cb === 'function') {
        process.nextTick(cb, null, info);
        return undefined;
      }
      return Promise.resolve(info);
    };
    transport.verify = function (cb) {
      log('mock', { service: 'smtp', method: 'verify' });
      if (typeof cb === 'function') {
        process.nextTick(cb, null, true);
        return undefined;
      }
      return Promise.resolve(true);
    };
    return transport;
  };
}

// ---------------------------------------------------------------------------------------------
// 4. (guarded) startup exits and crashes are logged instead of ending the process.

if (GUARDED) {
  const origExit = process.exit;
  // The harness uses this to give up for real.
  Object.defineProperty(global, '__codelensExit', { value: origExit.bind(process) });
  process.exit = function (code) {
    if (Date.now() < STARTUP_UNTIL) {
      const where = String(new Error().stack || '')
        .split('\n')
        .slice(2, 5)
        .map((s) => s.trim())
        .join(' | ');
      log('exit_blocked', { code: code === undefined ? null : code, where: where });
      return undefined;
    }
    return origExit.apply(process, arguments);
  };
  process.on('uncaughtException', (err) => {
    log('uncaught', { message: String((err && err.stack) || err).slice(0, 1500) });
    console.error('[codelens] uncaught exception (kept running):', err);
  });
  process.on('unhandledRejection', (reason) => {
    log('unhandled_rejection', {
      message: String((reason && reason.stack) || reason).slice(0, 1500),
    });
  });
}

// ---------------------------------------------------------------------------------------------
// 5. (harness) capture every Express app the project creates.

/**
 * Every Express app runs `app.init()` from the shared `express.application` prototype, however
 * express was imported (require, ESM import, a re-export), so hooking it catches them all.
 */
function patchExpress(express) {
  const proto = express && express.application;
  if (!proto || typeof proto.init !== 'function' || proto.__codelens) return;
  Object.defineProperty(proto, '__codelens', { value: true });
  const init = proto.init;
  proto.init = function () {
    (global.__codelensApps = global.__codelensApps || []).push(this);
    return init.apply(this, arguments);
  };
}

// ---------------------------------------------------------------------------------------------
// 5b. node-config: config/default.json is often git-ignored, so `config.get('mongoURI')` throws.
//     A property no config file defines gets a stand-in, typed from its name like an env key.

function patchConfig(config) {
  const proto = config && typeof config.get === 'function' && Object.getPrototypeOf(config);
  if (!proto || typeof proto.get !== 'function' || proto.__codelens) return;
  Object.defineProperty(proto, '__codelens', { value: true });
  const get = proto.get;
  proto.get = function (property) {
    try {
      return get.apply(this, arguments);
    } catch (e) {
      if (typeof property !== 'string' || !/is not defined/.test(String(e && e.message))) throw e;
      const key = property
        .split('.')
        .pop()
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[^A-Za-z0-9_]/g, '_')
        .toUpperCase();
      const type = KEY.test(key) ? inferType(key) : 'string';
      const value = synthValue(key, type, { seed: SEED });
      log('env', { key: 'config:' + property, type: type, value: value });
      return type === 'port' || type === 'number' ? Number(value) : value;
    }
  };
}

// ---------------------------------------------------------------------------------------------
// 6. Hook module loading (CJS; ESM imports of these packages go through the same cache).

const origLoad = Module._load;
Module._load = function (request) {
  const exp = origLoad.apply(this, arguments);
  try {
    if (request === 'mongodb') patchMongodb(exp);
    else if (request === 'mongoose') {
      patchMongoose(exp);
      // mongoose loads its own mongodb driver; make sure that copy is patched too.
      for (const file of Object.keys(require.cache)) {
        if (/[\\/]mongodb[\\/]lib[\\/]index\.js$/.test(file))
          patchMongodb(require.cache[file].exports);
      }
    } else if (request === 'config') patchConfig(exp);
    else if (request === 'nodemailer' && GUARDED) patchNodemailer(exp);
    else if (request === 'express' && HARNESS) patchExpress(exp);
  } catch (e) {
    log('shim_error', { part: 'load:' + request, message: String(e && e.message) });
  }
  return exp;
};

// Load these up front from the project folder, so ES-module imports get the patched copies.
try {
  const projectRequire = Module.createRequire(path.join(process.cwd(), 'noop.js'));
  const eager = MODE === 'frontend' ? [] : ['mongoose', 'mongodb'];
  if (GUARDED) eager.push('nodemailer');
  if (HARNESS) eager.push('express');
  for (const name of eager) {
    try {
      projectRequire.resolve(name);
    } catch (e) {
      continue;
    }
    try {
      projectRequire(name);
    } catch (e) {}
  }
} catch (e) {}

// ---------------------------------------------------------------------------------------------
// 7. Record every port a server listens on.

const origListen = net.Server.prototype.listen;
net.Server.prototype.listen = function () {
  this.once('listening', function () {
    try {
      const a = this.address();
      if (a && typeof a === 'object') log('listen', { port: a.port, address: a.address });
    } catch (e) {}
  });
  return origListen.apply(this, arguments);
};

log('shim_loaded', { mode: MODE, node: process.version, argv: process.argv.slice(1, 3) });
