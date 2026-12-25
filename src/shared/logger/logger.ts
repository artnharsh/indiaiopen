import type { FastifyServerOptions } from 'fastify';
import type { Env } from '../../config/env.js';

export function redactRequestUrl(url: string): string {
  return url.replace(/([?&]token=)[^&]+/gi, '$1[REDACTED]');
}

export function buildLoggerOptions(env: Env): FastifyServerOptions['logger'] {
  if (env.NODE_ENV === 'test' || env.LOG_LEVEL === 'silent') {
    return false;
  }

  return {
    level: env.LOG_LEVEL,
    serializers: {
      req(request) {
        return {
          method: request.method,
          url: redactRequestUrl(request.url ?? ''),
          hostname: request.hostname,
          remoteAddress: request.ip,
        };
      },
    },
    redact: {
      paths: ['req.headers.authorization', 'req.headers["x-signature"]'],
      censor: '[REDACTED]',
    },
  };
}
