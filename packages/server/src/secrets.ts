/**
 * Evaluator-supplied env values at rest: AES-256-GCM with a key from ENV_ENCRYPTION_KEY
 * (32 random bytes, base64). Stored as `v1:<base64 iv|tag|ciphertext>`. Decrypted only by the
 * worker, right before a run; plaintext is never logged, stored or sent anywhere else.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export type SecretBox = {
  seal: (values: Record<string, string>) => string;
  open: (sealed: string) => Record<string, string>;
};

export function secretBox(keyBase64: string): SecretBox {
  const key = Buffer.from(keyBase64, 'base64');
  if (key.length !== 32) throw new Error('ENV_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  return {
    seal(values) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
      return `v1:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
    },
    open(sealed) {
      if (!sealed.startsWith('v1:')) throw new Error('Unknown sealed value format');
      const raw = Buffer.from(sealed.slice(3), 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString(
        'utf8',
      );
      return JSON.parse(text) as Record<string, string>;
    },
  };
}
