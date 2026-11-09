/**
 * Fixed-window rate limit per client IP, in memory. Enough for one API process until auth and a
 * shared limit (Redis) arrive with Phase 15.
 */
import type { RequestHandler } from 'express';

export function rateLimit(opts: { max: number; windowMs: number }): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const now = Date.now();
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    const key = req.ip ?? 'unknown';
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + opts.windowMs };
      hits.set(key, entry);
    }
    entry.count++;
    if (entry.count > opts.max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      res.status(429).json({ error: 'rate_limited', message: 'Too many requests; try again soon' });
      return;
    }
    next();
  };
}
