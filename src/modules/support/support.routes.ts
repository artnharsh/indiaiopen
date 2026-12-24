import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { createAuthenticateHook, requireRoles } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import {
  askOrderSupport,
  getOpsDelaySummary,
  type LlmRunner,
} from './support.service.js';

interface SupportRoutesOptions {
  env: Env;
  pool: Pool;
  redis: Redis;
  llmRunner?: LlmRunner | null;
}

const askSupportBodySchema = z
  .object({
    order_id: z.string().uuid().optional(),
    orderId: z.string().uuid().optional(),
    question: z.string().min(1).max(1000).optional(),
    message: z.string().min(1).max(1000).optional(),
    query: z.string().min(1).max(1000).optional(),
  })
  .refine((data) => Boolean(data.question || data.message || data.query), {
    message: 'A support question (question, message, or query) is required',
  });

export const supportRoutes: FastifyPluginAsync<SupportRoutesOptions> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(opts.env);

  app.post(
    '/ask',
    {
      preHandler: [authenticate, requireRoles('customer', 'admin')],
      schema: {
        tags: ['support'],
        summary: 'Ask grounded AI support about order location, status, and delay reasons',
        security: [{ bearerAuth: [] }],
        body: askSupportBodySchema,
      },
    },
    async (request) => {
      const question =
        request.body.question ?? request.body.message ?? request.body.query ?? '';
      if (!question.trim()) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Support question cannot be empty');
      }

      return askOrderSupport(
        {
          env: opts.env,
          pool: opts.pool,
          redis: opts.redis,
          llmRunner: opts.llmRunner,
        },
        request.actor!,
        {
          order_id: request.body.order_id ?? request.body.orderId,
          question: question.trim(),
        },
      );
    },
  );

  app.get(
    '/ops/delays',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: {
        tags: ['support'],
        summary: 'Classify active order delays for operations (admin only)',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      return getOpsDelaySummary(opts.pool, opts.redis, opts.env.RIDER_OFFLINE_SECONDS);
    },
  );
};
