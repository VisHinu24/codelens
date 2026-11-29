import { describe, expect, it } from 'vitest';
import { maskBody, maskHeaders, maskText, maskValue } from './mask';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEyMyJ9.abcDEF123_-x';
const BCRYPT = '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

describe('masking', () => {
  it('hides tokens, hashes, keys and URL passwords in free text', () => {
    const out = maskText(
      `token ${JWT} hash ${BCRYPT} Bearer abcdefghijkl sk_live_abcdefghij12 mongodb://u:p4ss@db/x`,
    );
    for (const secret of [JWT, BCRYPT, 'abcdefghijkl', 'sk_live_abcdefghij12', 'p4ss']) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('mongodb://[hidden]@db/x');
  });

  it('hides secrets in truncated JSON that cannot be parsed', () => {
    const out = maskBody('{"user":{"name":"Asha","password":"hunter2","token":"abc123');
    expect(out).toContain('Asha');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('abc123');
  });

  it('masks sensitive keys at any depth and keeps the rest', () => {
    expect(
      maskValue({ a: 1, user: { passwordHash: 'x', email: 'a@b.c' }, list: [{ apiKey: 'k' }] }),
    ).toEqual({
      a: 1,
      user: { passwordHash: '[hidden]', email: 'a@b.c' },
      list: [{ apiKey: '[hidden]' }],
    });
  });

  it('masks request headers', () => {
    expect(
      maskHeaders({ authorization: 'Bearer x', cookie: 'sid=1', accept: 'application/json' }),
    ).toEqual({ authorization: '[hidden]', cookie: '[hidden]', accept: 'application/json' });
  });

  it('keeps ordinary error text readable', () => {
    const text = 'CastError: Cast to ObjectId failed for value "not-an-id"';
    expect(maskText(text)).toBe(text);
  });
});
