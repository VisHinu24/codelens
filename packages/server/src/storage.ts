import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import type { ServerEnv } from '@codelens/shared';
import { createWriteStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type StorageConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

export const storageConfigFromEnv = (env: ServerEnv): StorageConfig => ({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  bucket: env.S3_BUCKET,
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
});

const isNotFound = (err: unknown) => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
};

/** Thin wrapper over S3 so stages deal in keys, not SDK commands. Works with AWS S3 and SeaweedFS. */
export function createStorage(cfg: StorageConfig) {
  const client = new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    forcePathStyle: true,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    // Only send checksums when S3 requires them; not every S3-compatible server supports them.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const Bucket = cfg.bucket;

  return {
    bucket: Bucket,

    async putJson(key: string, value: unknown) {
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key: key,
          Body: JSON.stringify(value, null, 2),
          ContentType: 'application/json',
        }),
      );
      return key;
    },

    async putText(key: string, text: string, contentType = 'text/plain; charset=utf-8') {
      await client.send(
        new PutObjectCommand({ Bucket, Key: key, Body: text, ContentType: contentType }),
      );
      return key;
    },

    async getJson<T = unknown>(key: string): Promise<T> {
      const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      return JSON.parse(await res.Body!.transformToString()) as T;
    },

    async getText(key: string): Promise<string> {
      const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      return res.Body!.transformToString();
    },

    async getBytes(key: string): Promise<Buffer> {
      const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      return Buffer.from(await res.Body!.transformToByteArray());
    },

    /** Streams a (possibly large) body, e.g. an uploaded zip, using multipart upload. */
    async upload(key: string, body: Readable | Buffer, contentType: string) {
      await new Upload({
        client,
        params: { Bucket, Key: key, Body: body, ContentType: contentType },
      }).done();
      return key;
    },

    /** Streams an object to a local file (e.g. an uploaded zip for extraction). */
    async download(key: string, filePath: string) {
      const res = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      await pipeline(res.Body as Readable, createWriteStream(filePath));
      return filePath;
    },

    async exists(key: string) {
      try {
        await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return true;
      } catch (err) {
        if (isNotFound(err)) return false;
        throw err;
      }
    },

    /** Server-side copy within the bucket; keeps the bytes and content type. */
    async copy(fromKey: string, toKey: string) {
      const source = fromKey.split('/').map(encodeURIComponent).join('/');
      await client.send(
        new CopyObjectCommand({ Bucket, Key: toKey, CopySource: `${Bucket}/${source}` }),
      );
      return toKey;
    },

    /** Every key under a prefix, with its content type left to the caller. */
    async list(prefix: string) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const res = await client.send(
          new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const o of res.Contents ?? []) if (o.Key) keys.push(o.Key);
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (token);
      return keys;
    },

    async contentType(key: string) {
      const res = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
      return res.ContentType ?? 'application/octet-stream';
    },

    async delete(key: string) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },

    destroy() {
      client.destroy();
    },
  };
}
export type Storage = ReturnType<typeof createStorage>;
