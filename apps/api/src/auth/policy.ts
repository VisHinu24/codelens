/**
 * Route access. `policy(action)` goes first on every route: it requires a session, checks the
 * role against the shared policy table, and runs the rest of the route with the signed-in
 * user's org as `currentOrg()`. Public routers are marked with `publicRouter` instead.
 */
import { can, type PolicyAction } from '@codelens/shared';
import type { RequestHandler, Router } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpError } from '../errors';
import type { AuthContext } from './context';

const scope = new AsyncLocalStorage<AuthContext>();

export const POLICY_MARK = Symbol('codelens.policy');
export const PUBLIC_MARK = Symbol('codelens.public');

type Marked = RequestHandler & { [POLICY_MARK]?: PolicyAction };

export function policy(action: PolicyAction): RequestHandler {
  const handler: Marked = (req, _res, next) => {
    if (!req.auth) return next(new HttpError(401, 'unauthenticated', 'Sign in to continue'));
    if (!can(req.auth.role, action)) {
      return next(new HttpError(403, 'forbidden', 'Your role does not allow this'));
    }
    scope.run(req.auth, next);
  };
  handler[POLICY_MARK] = action;
  return handler;
}

/** The signed-in user of the current route; only available after `policy(...)`. */
export function currentAuth(): AuthContext {
  const auth = scope.getStore();
  if (!auth) throw new Error('currentAuth() used outside a route with a policy');
  return auth;
}

/** The org every query in the current route is limited to. */
export const currentOrg = () => currentAuth().orgId;

/** Runs `fn` as `auth`, for callbacks that lost the request's context (e.g. stream events). */
export const withAuth = <T>(auth: AuthContext, fn: () => T): T => scope.run(auth, fn);

/** Marks a router whose routes are reachable without a session (links carry a secret token). */
export function publicRouter<T extends Router>(router: T): T {
  (router as unknown as Record<symbol, boolean>)[PUBLIC_MARK] = true;
  return router;
}

/**
 * Refuses state changes started by another site. Browsers send `Origin` on such requests;
 * non-browser clients can't ride a user's cookies, so a missing header is allowed.
 */
export const sameOrigin =
  (appOrigin: string): RequestHandler =>
  (req, _res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin');
    const site = req.get('sec-fetch-site');
    if ((origin && origin !== appOrigin) || site === 'cross-site') {
      return next(new HttpError(403, 'cross_site', 'Request from another site refused'));
    }
    next();
  };
