import type { Logger } from '@codelens/server';
import type { ErrorRequestHandler } from 'express';
import multer from 'multer';
import { MAX_ZIP_BYTES } from '@codelens/shared';
import { ZodError } from 'zod';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Every error leaves as `{ error, message, issues? }`; internals are logged, never returned. */
export const errorHandler =
  (logger: Logger): ErrorRequestHandler =>
  (err, req, res, _next) => {
    if (err instanceof ZodError) {
      res.status(400).json({
        error: 'validation_failed',
        message: 'Request is invalid',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof multer.MulterError) {
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      res.status(tooBig ? 413 : 400).json({
        error: tooBig ? 'file_too_large' : 'invalid_upload',
        message: tooBig ? `Zip must be ${MAX_ZIP_BYTES / 1024 / 1024} MB or smaller` : err.message,
      });
      return;
    }
    // body-parser errors
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid_json', message: 'Body is not valid JSON' });
      return;
    }
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: 'body_too_large', message: 'Request body is too large' });
      return;
    }

    logger.error({ err, path: req.path }, 'unhandled error');
    res.status(500).json({ error: 'internal_error', message: 'Something went wrong' });
  };
