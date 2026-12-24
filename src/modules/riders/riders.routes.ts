import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { assertActorOrAdmin, createAuthenticateHook, requireRoles } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { OrderServiceHooks } from '../orders/orders.service.js';
import { acceptDispatchOffer, getActiveRiderOffers } from '../dispatch/dispatch.service.js';
import {
  getRiderLocation,
  recordRiderLocation,
  type RiderLocationHooks,
} from './riders.location.js';

interface RidersRoutesOptions {
  env: Env;
  pool: Pool;
  redis: Redis;
  locationHooks?: RiderLocationHooks;
  orderHooks?: OrderServiceHooks;
}

const riderParamsSchema = z.object({
  id: z.string().uuid(),
});

const acceptOfferParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

const updateLocationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const locationResponseSchema = z.object({
  rider_id: z.string().uuid(),
  lat: z.number(),
  lng: z.number(),
  online: z.boolean(),
  updated_at: z.string(),
});

const offersResponseSchema = z.object({
  offers: z.array(
    z.object({
      offer_id: z.string().uuid(),
      order_id: z.string().uuid(),
    }),
  ),
});

export const ridersRoutes: FastifyPluginAsync<RidersRoutesOptions> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(opts.env);

  app.post(
    '/:id/location',
    {
      preHandler: [authenticate, requireRoles('rider', 'admin')],
      schema: {
        tags: ['riders'],
        summary: 'Ingest rider GPS ping (5s cadence) into Redis GEO',
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
        body: updateLocationBodySchema,
        response: {
          200: locationResponseSchema,
        },
      },
    },
    async (request) => {
      assertActorOrAdmin(request.actor!, request.params.id);

      return recordRiderLocation(
        opts.redis,
        {
          riderId: request.params.id,
          lat: request.body.lat,
          lng: request.body.lng,
        },
        opts.env.RIDER_OFFLINE_SECONDS,
        opts.locationHooks,
      );
    },
  );

  app.get(
    '/:id/location',
    {
      preHandler: [authenticate, requireRoles('rider', 'admin')],
      schema: {
        tags: ['riders'],
        summary: 'Get latest rider location and online status',
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
        response: {
          200: locationResponseSchema,
        },
      },
    },
    async (request) => {
      assertActorOrAdmin(request.actor!, request.params.id);
      const snapshot = await getRiderLocation(
        opts.redis,
        request.params.id,
        opts.env.RIDER_OFFLINE_SECONDS,
      );
      if (!snapshot) {
        throw new AppError(404, 'RIDER_LOCATION_NOT_FOUND', 'No location recorded for rider');
      }
      return snapshot;
    },
  );

  app.get(
    '/:id/offers',
    {
      preHandler: [authenticate, requireRoles('rider', 'admin')],
      schema: {
        tags: ['riders'],
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
        response: {
          200: offersResponseSchema,
        },
      },
    },
    async (request) => {
      assertActorOrAdmin(request.actor!, request.params.id);
      const offers = await getActiveRiderOffers(opts.pool, request.params.id);
      return { offers };
    },
  );

  app.post(
    '/:id/offers/:offerId/accept',
    {
      preHandler: [authenticate, requireRoles('rider', 'admin')],
      schema: {
        tags: ['riders'],
        summary: 'Atomically accept a pending dispatch offer within rider capacity',
        security: [{ bearerAuth: [] }],
        params: acceptOfferParamsSchema,
      },
    },
    async (request) => {
      assertActorOrAdmin(request.actor!, request.params.id);
      return acceptDispatchOffer(
        opts.pool,
        request.params.id,
        request.params.offerId,
        opts.orderHooks,
        opts.redis,
      );
    },
  );
};
