import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { createAuthenticateHook } from '../../shared/auth/jwt.js';
import { getOrderTrackingSnapshot, orderTrackChannel } from './tracking.service.js';

interface TrackingRoutesOptions {
  env: Env;
  pool: Pool;
  redis: Redis;
}

const trackParamsSchema = z.object({
  id: z.string().uuid(),
});

export const trackingRoutes: FastifyPluginAsync<TrackingRoutesOptions> = async (
  fastify,
  opts,
) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(opts.env);

  app.get(
    '/:id/track',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['tracking'],
        summary: 'Subscribe to real-time order status, rider location, and ETA updates (SSE)',
        security: [{ bearerAuth: [] }],
        params: trackParamsSchema,
      },
    },
    async (request, reply) => {
      const orderId = request.params.id;
      const initialSnapshot = await getOrderTrackingSnapshot(
        opts.pool,
        opts.redis,
        orderId,
        opts.env.RIDER_OFFLINE_SECONDS,
        request.actor!,
        'snapshot',
      );

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const writeEvent = (data: string) => {
        if (!raw.writableEnded) {
          raw.write(`data: ${data}\n\n`);
        }
      };

      writeEvent(JSON.stringify(initialSnapshot));

      const channel = orderTrackChannel(orderId);
      let subscriber: Redis | null = null;
      if (typeof opts.redis.duplicate === 'function') {
        subscriber = opts.redis.duplicate();
        subscriber.on('message', (msgChannel, message) => {
          if (msgChannel === channel) {
            writeEvent(message);
          }
        });
        await subscriber.subscribe(channel);
      }

      const heartbeat = setInterval(() => {
        if (!raw.writableEnded) {
          raw.write(': heartbeat\n\n');
        }
      }, 15_000);
      heartbeat.unref();

      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        if (subscriber) {
          void subscriber
            .unsubscribe(channel)
            .then(() => subscriber?.quit())
            .catch(() => {});
        }
      };

      request.raw.on('close', cleanup);
    },
  );
};
