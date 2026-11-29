import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createSecretBox, gcpKmsKeyProvider, localKeyProvider, secretBoxFromEnv } from './secrets';

const KEY = randomBytes(32).toString('base64');
const values = { STRIPE_SECRET_KEY: 'sk_test_123', JWT_SECRET: 'shh' };

/** How Phase 4-14 sealed values: one AES-256-GCM key, `v1:<iv|tag|ciphertext>`. */
function sealV1(key: string, v: object) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv);
  const body = Buffer.concat([c.update(JSON.stringify(v), 'utf8'), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')}`;
}

/** Cloud KMS stand-in: a real AES key behind the REST shape of encrypt/decrypt. */
function fakeKms() {
  const kmsKey = randomBytes(32);
  const calls: string[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    const body = JSON.parse(String(init?.body));
    if (u.endsWith(':encrypt')) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', kmsKey, iv);
      const ct = Buffer.concat([c.update(Buffer.from(body.plaintext, 'base64')), c.final()]);
      const out = Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
      return new Response(JSON.stringify({ ciphertext: out }));
    }
    const raw = Buffer.from(body.ciphertext, 'base64');
    const d = createDecipheriv('aes-256-gcm', kmsKey, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const pt = Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('base64');
    return new Response(JSON.stringify({ plaintext: pt }));
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

const KMS_KEY = 'projects/p/locations/asia-south1/keyRings/codelens/cryptoKeys/secrets';

describe('secret box (envelope encryption)', () => {
  it('seals as v2 with a fresh data key each time and opens again', async () => {
    const box = createSecretBox(localKeyProvider(KEY));
    const a = await box.seal(values);
    const b = await box.seal(values);
    expect(a).toMatch(/^v2:bG9jYWw:/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('sk_test_123');
    expect(await box.open(a)).toEqual(values);
  });

  it('still opens v1 values with the legacy key', async () => {
    const box = createSecretBox(localKeyProvider(KEY), KEY);
    expect(await box.open(sealV1(KEY, values))).toEqual(values);
    await expect(createSecretBox(localKeyProvider(KEY)).open(sealV1(KEY, values))).rejects.toThrow(
      /ENV_ENCRYPTION_KEY/,
    );
  });

  it('refuses a tampered value and a value from another key', async () => {
    const box = createSecretBox(localKeyProvider(KEY));
    const sealed = await box.seal(values);
    const parts = sealed.split(':');
    const body = Buffer.from(parts[3]!, 'base64');
    body[body.length - 1]! ^= 1;
    parts[3] = body.toString('base64');
    await expect(box.open(parts.join(':'))).rejects.toThrow();
    const other = createSecretBox(localKeyProvider(randomBytes(32).toString('base64')));
    await expect(other.open(sealed)).rejects.toThrow();
  });

  it('wraps data keys with Cloud KMS, sending it only the data key', async () => {
    const kms = fakeKms();
    const box = createSecretBox(
      gcpKmsKeyProvider({ keyName: KMS_KEY, fetch: kms.fetch, accessToken: async () => 'tok' }),
    );
    const sealed = await box.seal(values);
    expect(sealed.split(':')[1]).toBe(Buffer.from(KMS_KEY).toString('base64url'));
    expect(await box.open(sealed)).toEqual(values);
    expect(kms.calls).toEqual([
      `https://cloudkms.googleapis.com/v1/${KMS_KEY}:encrypt`,
      `https://cloudkms.googleapis.com/v1/${KMS_KEY}:decrypt`,
    ]);
  });

  it('refuses the local provider in production and needs a key name for KMS', () => {
    expect(() => secretBoxFromEnv({ ENV_ENCRYPTION_KEY: KEY }, 'production')).toThrow(
      /refuses the local key provider/,
    );
    expect(() => secretBoxFromEnv({ KEY_PROVIDER: 'gcp-kms' }, 'production')).toThrow(
      /GCP_KMS_KEY/,
    );
    expect(() => secretBoxFromEnv({ GCP_KMS_KEY: 'not-a-key' }, 'production')).toThrow(
      /projects\//,
    );
    expect(secretBoxFromEnv({ GCP_KMS_KEY: KMS_KEY }, 'production')?.provider).toBe('gcp-kms');
    expect(secretBoxFromEnv({ ENV_ENCRYPTION_KEY: KEY }, 'development')?.provider).toBe('local');
    expect(secretBoxFromEnv({}, 'development')).toBeUndefined();
  });
});
