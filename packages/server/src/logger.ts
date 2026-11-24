import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

/** `/viva/<token>…` and `/shared/<token>…`: the token alone opens a student's viva or a report. */
const TOKEN_PATH = /^((?:\/api)?\/(?:viva|shared))\/[^/?#]+/;

/** A request URL safe to log: secret link tokens replaced. */
export const redactUrl = (url: string) => url.replace(TOKEN_PATH, '$1/[redacted]');

/**
 * pino-http request serializer that keeps link tokens out of request logs. pino-http wraps it,
 * so it receives the already-serialized request.
 */
export const redactedRequest = <T extends { url?: string; params?: Record<string, unknown> }>(
  req: T,
): T => ({
  ...req,
  ...(req.url !== undefined ? { url: redactUrl(req.url) } : {}),
  ...(req.params && 'token' in req.params
    ? { params: { ...req.params, token: '[redacted]' } }
    : {}),
});

/**
 * Structured JSON logs (one object per line) so every stage's timing and errors can be
 * searched later. Set LOG_PRETTY=true locally for human-readable output.
 */
export function createLogger(
  service: string,
  opts: { level?: string; pretty?: boolean; destination?: DestinationStream } = {},
) {
  const pretty = !opts.destination && (opts.pretty ?? process.env.LOG_PRETTY === 'true');
  const options: LoggerOptions = {
    level: opts.level ?? process.env.LOG_LEVEL ?? 'info',
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        '*.password',
        '*.secret',
        '*.token',
        // Evaluator-supplied .env values (and anything shaped like them).
        'req.body.env',
        'env',
        '*.env',
        '*.evaluatorEnv',
      ],
      censor: '[redacted]',
    },
    ...(pretty && {
      transport: {
        target: 'pino-pretty',
        options: { translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
      },
    }),
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}
