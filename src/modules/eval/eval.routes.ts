import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { AppError } from '../../shared/errors/app-error.js';
import { seedEvalActors } from './eval.service.js';

interface EvalRoutesOptions {
  env: Env;
  pool: Pool;
  redis?: Redis;
}

const createActorsBodySchema = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(1000).default(0),
  customers: z.number().int().min(0).max(1000).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().positive().max(20).default(2),
});

const createActorsResponseSchema = z.object({
  riders: z.array(
    z.object({
      id: z.string().uuid(),
      token: z.string(),
      capacity: z.number().int(),
    }),
  ),
  restaurants: z.array(
    z.object({
      id: z.string().uuid(),
      token: z.string(),
    }),
  ),
  customers: z.array(
    z.object({
      id: z.string().uuid(),
      token: z.string(),
    }),
  ),
});

export const evalRoutes: FastifyPluginAsync<EvalRoutesOptions> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.post(
    '/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Seed riders, restaurants, and customers for automated evaluation',
        body: createActorsBodySchema,
        response: {
          201: createActorsResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!opts.env.ENABLE_EVAL_HOOKS) {
        throw new AppError(404, 'EVAL_HOOKS_DISABLED', 'Eval hooks are disabled on this server');
      }

      const result = await seedEvalActors(opts.pool, opts.env, request.body, opts.redis);
      return reply.status(201).send(result);
    },
  );
};
