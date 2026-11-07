import { pino, type Logger } from 'pino';

export type { Logger };

/**
 * Structured JSON logs (one object per line) so every stage's timing and errors can be
 * searched later. Set LOG_PRETTY=true locally for human-readable output.
 */
export function createLogger(service: string, opts: { level?: string; pretty?: boolean } = {}) {
  const pretty = opts.pretty ?? process.env.LOG_PRETTY === 'true';
  return pino({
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
  });
}
