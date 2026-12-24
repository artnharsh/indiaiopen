import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { verifyActorToken } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import { getOrderTrackingSnapshot, orderTrackChannel } from './tracking.service.js';

interface TrackingRoutesOptions {
  env: Env;
  pool: Pool;
  redis: Redis;
}

const trackParamsSchema = z.object({
  id: z.string().uuid(),
});

const trackQuerySchema = z.object({
  token: z.string().min(1).optional(),
});

export const trackingRoutes: FastifyPluginAsync<TrackingRoutesOptions> = async (
  fastify,
  opts,
) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();

  app.get(
    '/:id/track',
    {
      schema: {
        tags: ['tracking'],
        summary: 'Subscribe to real-time order status, rider location, and ETA updates (SSE)',
        security: [{ bearerAuth: [] }],
        params: trackParamsSchema,
        querystring: trackQuerySchema,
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
      const orderId = request.params.id;
      const channel = orderTrackChannel(orderId);

      // Subscribe before reading initial snapshot so events during snapshot query are buffered
      const buffered: string[] = [];
      let snapshotSent = false;
      let subscriber: Redis | null = null;
      let closed = false;

      if (typeof opts.redis.duplicate === 'function') {
        subscriber = opts.redis.duplicate();
        subscriber.on('message', (msgChannel, message) => {
          if (msgChannel !== channel || closed) return;
          if (!snapshotSent) {
            buffered.push(message);
          } else if (!reply.raw.writableEnded) {
            reply.raw.write(`data: ${message}\n\n`);
          }
        });
        await subscriber.subscribe(channel);
      }

      let initialSnapshot;
      try {
        initialSnapshot = await getOrderTrackingSnapshot(
          opts.pool,
          opts.redis,
          orderId,
          opts.env.RIDER_OFFLINE_SECONDS,
          actor,
          'snapshot',
        );
      } catch (err) {
        if (subscriber) {
          await subscriber.unsubscribe(channel).catch(() => {});
          await subscriber.quit().catch(() => {});
        }
        throw err;
      }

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
      for (const msg of buffered) {
        writeEvent(msg);
      }
      buffered.length = 0;
      snapshotSent = true;

      const heartbeat = setInterval(() => {
        if (!raw.writableEnded) {
          raw.write(': heartbeat\n\n');
        }
      }, 15_000);
      heartbeat.unref();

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
