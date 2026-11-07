'use strict';
/**
 * Tier 3 harness: serve the project's routes in-process when its server won't start.
 * Runs with the shim in harness mode (Express apps captured, exits blocked, services mocked).
 *
 *   1. Load the entry file (CJS, or ESM via import()). Errors are recorded, not fatal.
 *   2. If an Express app with routes was created, serve it on CODELENS_HARNESS_PORT.
 *   3. Otherwise import each router file directly and mount it on a fresh app at its prefix.
 *
 * Writes what it did to CODELENS_HARNESS_RESULT (JSON). Env: CODELENS_HARNESS_ENTRY,
 * CODELENS_HARNESS_ROUTERS (JSON [{file, prefix}]), CODELENS_HARNESS_PORT.
 */
const fs = require('fs');
const http = require('http');
const Module = require('module');
const { pathToFileURL } = require('url');

const ENTRY = process.env.CODELENS_HARNESS_ENTRY;
const ROUTERS = JSON.parse(process.env.CODELENS_HARNESS_ROUTERS || '[]');
const PORT = Number(process.env.CODELENS_HARNESS_PORT || 47100);
const OUT = process.env.CODELENS_HARNESS_RESULT || '/tmp/.codelens-harness.json';

const result = {
  mode: null,
  routes: 0,
  port: null,
  entryError: null,
  mounted: [],
  routerErrors: [],
};
/** Gives up: tells the probe (via the exit file) and really exits, past the shim's exit guard. */
function fail() {
  report();
  try {
    if (process.env.CODELENS_EXIT_FILE) fs.writeFileSync(process.env.CODELENS_EXIT_FILE, '1');
  } catch (e) {}
  (global.__codelensExit || process.exit)(1);
}
const report = () => {
  try {
    fs.writeFileSync(OUT, JSON.stringify(result));
  } catch (e) {}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (e) => String((e && e.stack) || e).slice(0, 1500);

function withTimeout(promise, ms, what) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(what + ' timed out')), ms)),
  ]);
}

async function load(file) {
  try {
    return require(file);
  } catch (e) {
    const esm =
      e &&
      (e.code === 'ERR_REQUIRE_ESM' ||
        e.code === 'ERR_REQUIRE_ASYNC_MODULE' ||
        /Cannot use import statement|Unexpected token 'export'/.test(String(e.message)));
    if (!esm) throw e;
    return import(pathToFileURL(file).href);
  }
}

/** Route handlers reachable from an Express app or router (Express 4 and 5). */
function countRoutes(appOrRouter) {
  let router = appOrRouter && (appOrRouter._router || appOrRouter.router);
  if (!router && Array.isArray(appOrRouter && appOrRouter.stack)) router = appOrRouter;
  const stack = (router && router.stack) || [];
  let n = 0;
  for (const layer of stack) {
    if (layer.route) n++;
    else if (layer.handle && Array.isArray(layer.handle.stack)) n += countRoutes(layer.handle);
  }
  return n;
}

const isRouter = (r) => typeof r === 'function' && Array.isArray(r.stack);

function serve(app) {
  http.createServer(app).listen(PORT, '0.0.0.0', () => {
    result.port = PORT;
    report();
  });
}

(async () => {
  if (ENTRY) {
    try {
      await withTimeout(load(ENTRY), 20000, 'loading the entry file');
    } catch (e) {
      result.entryError = short(e);
    }
    await sleep(3000); // routes are sometimes added after an async step (e.g. a DB connect)
  }

  const apps = (global.__codelensApps || [])
    .map((app) => ({ app: app, routes: countRoutes(app) }))
    .sort((a, b) => b.routes - a.routes);
  if (apps[0] && apps[0].routes > 0) {
    result.mode = 'app';
    result.routes = apps[0].routes;
    return serve(apps[0].app);
  }

  // No usable app: build one from the router files.
  let express;
  try {
    express = Module.createRequire(ENTRY || process.cwd() + '/noop.js')('express');
  } catch (e) {
    result.entryError = result.entryError || short(e);
    return fail();
  }
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  for (const r of ROUTERS) {
    try {
      const mod = await withTimeout(load(r.file), 10000, 'loading ' + r.file);
      const candidates = [
        mod,
        mod && mod.default,
        mod && mod.router,
        mod && mod.default && mod.default.default,
      ];
      const router = candidates.find(isRouter);
      if (!router) {
        result.routerErrors.push({ file: r.file, error: 'no Express router exported' });
        continue;
      }
      app.use(r.prefix || '/', router);
      result.mounted.push({ file: r.file, prefix: r.prefix || '/', routes: countRoutes(router) });
    } catch (e) {
      result.routerErrors.push({ file: r.file, error: short(e).slice(0, 500) });
    }
  }
  result.routes = countRoutes(app);
  if (result.routes > 0) {
    result.mode = 'routers';
    return serve(app);
  }
  fail();
})();
