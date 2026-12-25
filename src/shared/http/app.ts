import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { Env } from '../../config/env.js';
import { AppError, formatErrorResponse } from '../errors/app-error.js';
import { verifyActorToken } from '../auth/jwt.js';
import { buildLoggerOptions } from '../logger/logger.js';
import { authRoutes } from '../../modules/auth/auth.routes.js';
import { evalRoutes } from '../../modules/eval/eval.routes.js';
import { ordersRoutes } from '../../modules/orders/orders.routes.js';
import { paymentsRoutes } from '../../modules/payments/payments.routes.js';
import { ridersRoutes } from '../../modules/riders/riders.routes.js';
import { trackingRoutes } from '../../modules/tracking/tracking.routes.js';
import { supportRoutes } from '../../modules/support/support.routes.js';
import type { LlmRunner } from '../../modules/support/support.service.js';
import type { RiderLocationHooks } from '../../modules/riders/riders.location.js';
import type { OrderServiceHooks } from '../../modules/orders/orders.service.js';

export interface AppDependencies {
  env: Env;
  pool: Pool;
  redis: Redis;
  orderHooks?: OrderServiceHooks;
  riderLocationHooks?: RiderLocationHooks;
  llmRunner?: LlmRunner | null;
}

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  const app = Fastify({
    logger: buildLoggerOptions(deps.env),
    requestIdHeader: 'x-request-id',
    trustProxy: true,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live API',
        description: 'Order dispatch and live tracking backend',
        version: '0.1.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
  });

  if (deps.env.RATE_LIMIT_ENABLED) {
    const redisStore =
      typeof (deps.redis as { defineCommand?: unknown }).defineCommand === 'function'
        ? deps.redis
        : undefined;

    await app.register(rateLimit, {
      global: true,
      max: deps.env.RATE_LIMIT_MAX,
      timeWindow: deps.env.RATE_LIMIT_WINDOW_MS,
      ...(redisStore ? { redis: redisStore, nameSpace: 'tomato:ratelimit:' } : {}),
      skipOnError: true,
      allowList: (request) =>
        request.url === '/' ||
        request.url === '/health' ||
        request.url.startsWith('/docs') ||
        request.url.startsWith('/api/eval') ||
        request.url.startsWith('/api/payments/webhook'),
      keyGenerator: (request) => {
        if (request.actor) {
          return `actor:${request.actor.id}`;
        }
        const auth = request.headers.authorization;
        if (auth && auth.startsWith('Bearer ')) {
          try {
            const actor = verifyActorToken(auth.slice('Bearer '.length).trim(), deps.env);
            request.actor = actor;
            return `actor:${actor.id}`;
          } catch {
            return `ip:${request.ip}`;
          }
        }
        return `ip:${request.ip}`;
      },
      errorResponseBuilder: (_request, context) =>
        new AppError(
          context.statusCode,
          'RATE_LIMIT_EXCEEDED',
          `Rate limit exceeded. Try again in ${context.after}`,
          { max: context.max, retryAfter: context.after },
        ),
    });
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply
        .status(error.statusCode)
        .send(formatErrorResponse(error.code, error.message, request.id, error.details));
    }

    const fastifyErr = error as { statusCode?: number; validation?: unknown; message: string };
    if (fastifyErr.validation || fastifyErr.statusCode === 400) {
      return reply
        .status(400)
        .send(
          formatErrorResponse(
            'VALIDATION_ERROR',
            fastifyErr.message || 'Request validation failed',
            request.id,
            fastifyErr.validation,
          ),
        );
    }

    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply
        .status(fastifyErr.statusCode)
        .send(formatErrorResponse('REQUEST_ERROR', fastifyErr.message, request.id));
    }

    request.log.error({ err: error }, 'Unhandled request error');
    return reply
      .status(500)
      .send(
        formatErrorResponse('INTERNAL_SERVER_ERROR', 'An unexpected error occurred', request.id),
      );
  });

  app.setNotFoundHandler((request, reply) => {
    return reply
      .status(404)
      .send(
        formatErrorResponse(
          'NOT_FOUND',
          `Route ${request.method} ${request.url} not found`,
          request.id,
        ),
      );
  });

  app.get('/', async () => {
    return {
      service: 'Tomato Live',
      status: 'ok',
      docs: '/docs',
      health: '/health',
    };
  });

  app.get('/health', async (_request, reply) => {
    try {
      await deps.pool.query('SELECT 1');
      await deps.redis.ping();
      return { status: 'ok', postgres: 'ok', redis: 'ok' };
    } catch (err) {
      return reply.status(503).send({
        status: 'degraded',
        message: err instanceof Error ? err.message : 'Dependency check failed',
      });
    }
  });

  await app.register(authRoutes, {
    prefix: '/api/auth',
    env: deps.env,
    pool: deps.pool,
  });

  await app.register(evalRoutes, {
    prefix: '/api/eval',
    env: deps.env,
    pool: deps.pool,
    redis: deps.redis,
  });

  await app.register(ordersRoutes, {
    prefix: '/api/orders',
    env: deps.env,
    pool: deps.pool,
    hooks: deps.orderHooks,
  });

  await app.register(trackingRoutes, {
    prefix: '/api/orders',
    env: deps.env,
    pool: deps.pool,
    redis: deps.redis,
  });

  await app.register(paymentsRoutes, {
    prefix: '/api/payments',
    env: deps.env,
    pool: deps.pool,
    hooks: deps.orderHooks,
  });

  await app.register(ridersRoutes, {
    prefix: '/api/riders',
    env: deps.env,
    pool: deps.pool,
    redis: deps.redis,
    locationHooks: deps.riderLocationHooks,
    orderHooks: deps.orderHooks,
  });

  await app.register(supportRoutes, {
    prefix: '/api/support',
    env: deps.env,
    pool: deps.pool,
    redis: deps.redis,
    llmRunner: deps.llmRunner,
  });

  return app;
}
