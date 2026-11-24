/**
 * Secrets at rest (evaluator .env values, webhook signing secrets): envelope encryption.
 *
 * Each value gets a fresh AES-256-GCM data key; the data key is wrapped by a key provider and
 * stored next to the ciphertext as `v2:<keyId>:<wrapped key>:<iv|tag|ciphertext>` (keyId
 * base64url, the rest base64). Providers: `local` (development; wraps with ENV_ENCRYPTION_KEY)
 * and `gcp-kms` (Google Cloud KMS, used at deployment). Production refuses the local provider.
 *
 * `v1:` values (one AES-256-GCM key straight from ENV_ENCRYPTION_KEY) still open, and
 * `npm run secrets:rewrap` turns them into `v2:`. Plaintext is never logged or stored.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export type SecretBox = {
  seal: (values: Record<string, string>) => Promise<string>;
  open: (sealed: string) => Promise<Record<string, string>>;
  /** Which provider new values are wrapped with. */
  provider: string;
};

export type KeyProvider = {
  name: 'local' | 'gcp-kms';
  /** Recorded in each sealed value, so the right key unwraps it later. */
  keyId: string;
  wrap: (dataKey: Buffer) => Promise<Buffer>;
  unwrap: (keyId: string, wrapped: Buffer) => Promise<Buffer>;
};

function gcmSeal(key: Buffer, plain: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function gcmOpen(key: Buffer, raw: Buffer) {
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
}

const masterKey = (keyBase64: string) => {
  const key = Buffer.from(keyBase64, 'base64');
  if (key.length !== 32) throw new Error('ENV_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  return key;
};

/** Development: the data key is wrapped with ENV_ENCRYPTION_KEY on this machine. */
export function localKeyProvider(keyBase64: string): KeyProvider {
  const key = masterKey(keyBase64);
  return {
    name: 'local',
    keyId: 'local',
    wrap: async (dataKey) => gcmSeal(key, dataKey),
    unwrap: async (keyId, wrapped) => {
      if (keyId !== 'local')
        throw new Error(`This value was sealed with ${keyId}, not the local key`);
      return gcmOpen(key, wrapped);
    },
  };
}

export type GcpKmsOptions = {
  /** projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k> */
  keyName: string;
  /** OAuth access token for Cloud KMS; defaults to the VM's service account (metadata server). */
  accessToken?: () => Promise<string>;
  fetch?: typeof fetch;
};

const KMS_KEY_NAME = /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/;

/** Token of the VM's attached service account, cached until shortly before it expires. */
function metadataToken(http: typeof fetch) {
  let cached: { token: string; until: number } | null = null;
  return async () => {
    if (cached && Date.now() < cached.until) return cached.token;
    const res = await http(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'metadata-flavor': 'Google' } },
    );
    if (!res.ok) throw new Error(`Could not get a Google access token (${res.status})`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    cached = { token: body.access_token, until: Date.now() + (body.expires_in - 60) * 1000 };
    return cached.token;
  };
}

/** Deployment: data keys are wrapped and unwrapped by Google Cloud KMS; the key never leaves it. */
export function gcpKmsKeyProvider(opts: GcpKmsOptions): KeyProvider {
  if (!KMS_KEY_NAME.test(opts.keyName)) {
    throw new Error('GCP_KMS_KEY must be projects/…/locations/…/keyRings/…/cryptoKeys/…');
  }
  const http = opts.fetch ?? fetch;
  const token = opts.accessToken ?? metadataToken(http);
  async function call(keyName: string, op: 'encrypt' | 'decrypt', body: object) {
    const res = await http(`https://cloudkms.googleapis.com/v1/${keyName}:${op}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Cloud KMS ${op} failed (${res.status})`);
    return (await res.json()) as { ciphertext?: string; plaintext?: string };
  }
  return {
    name: 'gcp-kms',
    keyId: opts.keyName,
    wrap: async (dataKey) =>
      Buffer.from(
        (await call(opts.keyName, 'encrypt', { plaintext: dataKey.toString('base64') }))
          .ciphertext!,
        'base64',
      ),
    unwrap: async (keyId, wrapped) => {
      if (!KMS_KEY_NAME.test(keyId)) throw new Error('Sealed value names an unknown KMS key');
      return Buffer.from(
        (await call(keyId, 'decrypt', { ciphertext: wrapped.toString('base64') })).plaintext!,
        'base64',
      );
    },
  };
}

/**
 * Seals with `provider`; opens `v2:` values with it and `v1:` values with `legacyKeyBase64`
 * (ENV_ENCRYPTION_KEY), when given.
 */
export function createSecretBox(provider: KeyProvider, legacyKeyBase64?: string): SecretBox {
  const legacy = legacyKeyBase64 ? masterKey(legacyKeyBase64) : null;
  return {
    provider: provider.name,
    async seal(values) {
      const dataKey = randomBytes(32);
      const wrapped = await provider.wrap(dataKey);
      const body = gcmSeal(dataKey, Buffer.from(JSON.stringify(values), 'utf8'));
      dataKey.fill(0);
      return [
        'v2',
        Buffer.from(provider.keyId).toString('base64url'),
        wrapped.toString('base64'),
        body.toString('base64'),
      ].join(':');
    },
    async open(sealed) {
      if (sealed.startsWith('v1:')) {
        if (!legacy) throw new Error('A v1 value needs ENV_ENCRYPTION_KEY to open');
        return JSON.parse(gcmOpen(legacy, Buffer.from(sealed.slice(3), 'base64')).toString('utf8'));
      }
      const [version, keyId, wrapped, body] = sealed.split(':');
      if (version !== 'v2' || !keyId || !wrapped || !body) {
        throw new Error('Unknown sealed value format');
      }
      const dataKey = await provider.unwrap(
        Buffer.from(keyId, 'base64url').toString('utf8'),
        Buffer.from(wrapped, 'base64'),
      );
      try {
        return JSON.parse(gcmOpen(dataKey, Buffer.from(body, 'base64')).toString('utf8'));
      } finally {
        dataKey.fill(0);
      }
    },
  };
}

/** The legacy single-key box (v1); kept for tests and the re-wrap script. */
export function secretBox(keyBase64: string): SecretBox {
  return createSecretBox(localKeyProvider(keyBase64), keyBase64);
}

export type KeyProviderEnv = {
  KEY_PROVIDER?: 'local' | 'gcp-kms';
  GCP_KMS_KEY?: string;
  ENV_ENCRYPTION_KEY?: string;
};

/**
 * The secret box for this process, or undefined when nothing is configured (secrets are then
 * refused). Production refuses the local provider, like the sandbox refuses runc.
 */
export function secretBoxFromEnv(env: KeyProviderEnv, nodeEnv = process.env.NODE_ENV) {
  const kind = env.KEY_PROVIDER ?? (env.GCP_KMS_KEY ? 'gcp-kms' : 'local');
  if (kind === 'gcp-kms') {
    if (!env.GCP_KMS_KEY) throw new Error('KEY_PROVIDER=gcp-kms needs GCP_KMS_KEY');
    return createSecretBox(gcpKmsKeyProvider({ keyName: env.GCP_KMS_KEY }), env.ENV_ENCRYPTION_KEY);
  }
  if (nodeEnv === 'production') {
    throw new Error(
      'Production refuses the local key provider: set KEY_PROVIDER=gcp-kms and GCP_KMS_KEY',
    );
  }
  return env.ENV_ENCRYPTION_KEY
    ? createSecretBox(localKeyProvider(env.ENV_ENCRYPTION_KEY), env.ENV_ENCRYPTION_KEY)
    : undefined;
}
