import type { FastifyServerOptions } from 'fastify';
import type { Env } from '../../config/env.js';

export function buildLoggerOptions(env: Env): FastifyServerOptions['logger'] {
  if (env.NODE_ENV === 'test' || env.LOG_LEVEL === 'silent') {
    return false;
  }

  return {
    level: env.LOG_LEVEL,
    redact: {
      paths: ['req.headers.authorization', 'req.headers["x-signature"]'],
      censor: '[REDACTED]',
    },
  };
}
