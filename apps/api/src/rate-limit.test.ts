import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { rateLimit } from './rate-limit';

const call = (limit: ReturnType<typeof rateLimit>, ip: string) => {
  const res = { status: vi.fn(), json: vi.fn(), setHeader: vi.fn() };
  res.status.mockReturnValue(res);
  const next = vi.fn();
  limit({ ip } as Request, res as unknown as Response, next);
  return { passed: next.mock.calls.length === 1, status: res.status.mock.calls[0]?.[0] };
};

describe('rateLimit', () => {
  it('allows `max` requests per window per IP, then answers 429', () => {
    const limit = rateLimit({ max: 2, windowMs: 60_000 });
    expect(call(limit, '1.1.1.1').passed).toBe(true);
    expect(call(limit, '1.1.1.1').passed).toBe(true);
    expect(call(limit, '1.1.1.1')).toEqual({ passed: false, status: 429 });
    expect(call(limit, '2.2.2.2').passed).toBe(true); // other clients are counted separately
  });

  it('starts a new window once the old one ends', () => {
    vi.useFakeTimers();
    const limit = rateLimit({ max: 1, windowMs: 1000 });
    expect(call(limit, 'x').passed).toBe(true);
    expect(call(limit, 'x').passed).toBe(false);
    vi.advanceTimersByTime(1001);
    expect(call(limit, 'x').passed).toBe(true);
    vi.useRealTimers();
  });
});
