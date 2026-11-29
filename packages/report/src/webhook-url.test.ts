import { describe, expect, it } from 'vitest';
import { isPublicAddress, parseWebhookUrl, publicOnlyLookup } from './webhook-url';

describe('webhook address checks', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::7f00:1',
  ])('refuses %s', (ip) => expect(isPublicAddress(ip)).toBe(false));

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('allows %s', (ip) =>
    expect(isPublicAddress(ip)).toBe(true),
  );

  it.each([
    'http://example.com/hook',
    'https://user:pw@example.com/hook',
    'https://example.com:8443/hook',
    'https://localhost/hook',
    'https://intranet/hook',
    'https://db.internal/hook',
    'https://127.0.0.1/hook',
    'https://[::1]/hook',
    'https://[::ffff:7f00:1]/hook',
    'https://2130706433/hook',
    'https://169.254.169.254/latest',
    'not a url',
  ])('rejects the URL %s', (url) => expect(parseWebhookUrl(url)).toHaveProperty('error'));

  it('accepts a public https URL', () => {
    expect(parseWebhookUrl('https://grades.example.com/hook')).toBeInstanceOf(URL);
  });

  it('refuses a name that resolves to a private address at connection time', async () => {
    const err = await new Promise((resolve) =>
      publicOnlyLookup('localhost', {}, (e) => resolve(e)),
    );
    expect(err).toMatchObject({ code: 'EPRIVATEADDR' });
  });
});
