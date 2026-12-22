import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { createAuthenticateHook, requireRoles } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import { ORDER_STATUSES } from './orders.state-machine.js';
import {
  createOrderIdempotent,
  getOrderById,
  transitionOrderStatus,
  type OrderServiceHooks,
} from './orders.service.js';

interface OrdersRoutesOptions {
  env: Env;
  pool: Pool;
  hooks?: OrderServiceHooks;
}

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const createOrderBodySchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z
    .array(
      z
        .object({
          name: z.string().optional(),
          menu_item_id: z.string().optional(),
          quantity: z.number().int().positive().optional(),
          qty: z.number().int().positive().optional(),
          price: z.number().nonnegative().optional(),
          unit_price: z.number().nonnegative().optional(),
        })
        .passthrough(),
    )
    .optional(),
  total: z.number().positive().optional(),
  delivery: latLngSchema.optional(),
  dropoff: latLngSchema.optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
});

const orderParamsSchema = z.object({
  id: z.string().uuid(),
});

const updateStatusBodySchema = z.object({
  status: z.enum(ORDER_STATUSES),
  reason: z.string().max(500).optional(),
});

const orderResponseSchema = z.object({
  id: z.string().uuid(),
  customer_id: z.string().uuid(),
  restaurant_id: z.string().uuid(),
  rider_id: z.string().uuid().nullable(),
  status: z.enum(ORDER_STATUSES),
  payment_status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED']),
  total: z.number(),
  delivery_lat: z.number(),
  delivery_lng: z.number(),
  items: z.array(z.unknown()),
  ready_at: z.string().nullable(),
  assigned_at: z.string().nullable(),
  picked_up_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  cancellation_reason: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const ordersRoutes: FastifyPluginAsync<OrdersRoutesOptions> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(opts.env);

  app.post(
    '/',
    {
      preHandler: [authenticate, requireRoles('customer', 'admin')],
      schema: {
        tags: ['orders'],
        summary: 'Create a new order idempotently (requires Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        headers: z
          .object({
            'idempotency-key': z.string().min(1).max(255).optional(),
          })
          .passthrough(),
        body: createOrderBodySchema,
        response: {
          200: orderResponseSchema,
          201: orderResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = request.headers['idempotency-key'];
      if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
        throw new AppError(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required',
        );
      }

      const result = await createOrderIdempotent(
        opts.pool,
        request.actor!,
        idempotencyKey.trim(),
        request.body,
      );
      return reply.status(result.statusCode).send(result.order);
    },
  );

  app.get(
    '/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['orders'],
        summary: 'Fetch an order by ID',
        security: [{ bearerAuth: [] }],
        params: orderParamsSchema,
        response: {
          200: orderResponseSchema,
        },
      },
    },
    async (request) => {
      return getOrderById(opts.pool, request.params.id, request.actor!);
    },
  );

  app.post(
    '/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['orders'],
        summary: 'Transition an order to a new legal status',
        security: [{ bearerAuth: [] }],
        params: orderParamsSchema,
        body: updateStatusBodySchema,
        response: {
          200: orderResponseSchema,
        },
      },
    },
    async (request) => {
      return transitionOrderStatus(
        opts.pool,
        request.params.id,
        request.body.status,
        request.actor!,
        request.body.reason,
        opts.hooks,
      );
    },
  );
};
