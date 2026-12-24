import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import {
  assertActorOrAdmin,
  createAuthenticateHook,
  requireRoles,
  verifyActorToken,
} from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { OrderServiceHooks } from '../orders/orders.service.js';
import {
  acceptDispatchOffer,
  getActiveRiderOffers,
  riderOffersStreamChannel,
} from '../dispatch/dispatch.service.js';
import { createTrackingHub } from '../tracking/tracking.service.js';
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
  const offerHub = createTrackingHub(opts.redis);

  fastify.addHook('onClose', async () => {
    await offerHub.close();
  });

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
      const offers = await getActiveRiderOffers(opts.pool, request.params.id, opts.redis);
      return { offers };
    },
  );

  app.get(
    '/:id/offers/stream',
    {
      schema: {
        tags: ['riders'],
        summary: 'Subscribe to real-time push dispatch offers for a rider (SSE)',
        security: [{ bearerAuth: [] }],
        params: riderParamsSchema,
        querystring: z.object({ token: z.string().min(1).optional() }),
      },
    },
    async (request, reply) => {
      const authHeader = request.headers.authorization;
      const bearerToken =
        authHeader && authHeader.startsWith('Bearer ')
          ? authHeader.slice('Bearer '.length).trim()
          : undefined;
      const rawToken = bearerToken || request.query.token;
      if (!rawToken) {
        throw new AppError(401, 'UNAUTHORIZED', 'Missing authorization token');
      }
      const actor = verifyActorToken(rawToken, opts.env);
      if (actor.role !== 'rider' && actor.role !== 'admin') {
        throw new AppError(403, 'FORBIDDEN', 'Role is not permitted for this action');
      }
      assertActorOrAdmin(actor, request.params.id);

      const channel = riderOffersStreamChannel(request.params.id);
      const buffered: string[] = [];
      let snapshotSent = false;
      let closed = false;

      const unsubscribe = await offerHub.subscribe(channel, (message) => {
        if (closed) return;
        if (!snapshotSent) {
          buffered.push(message);
        } else if (!reply.raw.writableEnded) {
          reply.raw.write(`data: ${message}\n\n`);
        }
      });

      const onEarlyClose = () => {
        if (closed) return;
        closed = true;
        void unsubscribe();
      };
      request.raw.on('close', onEarlyClose);

      let existingOffers;
      try {
        existingOffers = await getActiveRiderOffers(opts.pool, request.params.id, opts.redis);
      } catch (err) {
        request.raw.off('close', onEarlyClose);
        closed = true;
        await unsubscribe();
        throw err;
      }

      if (closed || request.raw.destroyed) {
        closed = true;
        await unsubscribe();
        return;
      }

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const writeFrame = (data: string) => {
        if (!raw.writableEnded) {
          raw.write(`data: ${data}\n\n`);
        }
      };

      writeFrame(JSON.stringify({ type: 'snapshot', offers: existingOffers }));
      for (const msg of buffered) {
        writeFrame(msg);
      }
      buffered.length = 0;
      snapshotSent = true;

      const heartbeat = setInterval(() => {
        if (!raw.writableEnded) {
          raw.write(': keepalive\n\n');
        }
      }, 15_000);
      heartbeat.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        void unsubscribe();
      };
      request.raw.off('close', onEarlyClose);
      request.raw.on('close', cleanup);
      raw.on('close', cleanup);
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
