/**
 * Cache of LLM replies, keyed by commit hash + provider + model + prompt hash + input. The same
 * commit evaluated twice makes no new calls and gives the same answers (PRD: caching by commit).
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LlmResponse } from './types';

export type CachedReply = Pick<LlmResponse, 'text' | 'model' | 'usage' | 'stop'>;

export interface LlmCache {
  get(key: string): Promise<CachedReply | null>;
  set(key: string, value: CachedReply): Promise<void>;
}

export type CacheKeyParts = {
  /** Commit SHA, or a content hash of the upload when there is no git history. */
  commit: string;
  provider: string;
  model: string;
  promptHash: string;
  input: string;
};

/** `<commit>/<sha256>`: grouped by commit so one commit's entries can be listed or dropped. */
export function cacheKey(p: CacheKeyParts) {
  const h = createHash('sha256')
    .update([p.provider, p.model, p.promptHash, p.input].join('\u0000'))
    .digest('hex');
  return `${p.commit.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}/${h}`;
}

export function memoryCache(): LlmCache & { size(): number } {
  const map = new Map<string, CachedReply>();
  return {
    get: async (k) => map.get(k) ?? null,
    set: async (k, v) => void map.set(k, v),
    size: () => map.size,
  };
}

/** One JSON file per entry under `dir` (benchmarks and local runs). */
export function fileCache(dir: string): LlmCache {
  const path = (k: string) => join(dir, `${k}.json`);
  return {
    async get(k) {
      try {
        return JSON.parse(await readFile(path(k), 'utf8')) as CachedReply;
      } catch {
        return null;
      }
    },
    async set(k, v) {
      const p = path(k);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(`${p}.tmp`, JSON.stringify(v));
      await rename(`${p}.tmp`, p);
    },
  };
}

/** Object storage (the worker): entries live under `prefix`, e.g. `{org}/ai-cache/`. */
export function storageCache(
  storage: {
    exists(key: string): Promise<boolean>;
    getJson<T>(key: string): Promise<T>;
    putJson(key: string, value: unknown): Promise<unknown>;
  },
  prefix: string,
): LlmCache {
  const key = (k: string) => `${prefix}${k}.json`;
  return {
    async get(k) {
      return (await storage.exists(key(k))) ? storage.getJson<CachedReply>(key(k)) : null;
    },
    async set(k, v) {
      await storage.putJson(key(k), v);
    },
  };
}
