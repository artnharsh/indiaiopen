import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { verifyActorToken } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import {
  createTrackingHub,
  getOrderTrackingSnapshot,
  orderTrackChannel,
} from './tracking.service.js';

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

export const trackingRoutes: FastifyPluginAsync<TrackingRoutesOptions> = async (fastify, opts) => {
  const app = fastify.withTypeProvider<ZodTypeProvider>();
  const hub = createTrackingHub(opts.redis);

  fastify.addHook('onClose', async () => {
    await hub.close();
  });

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

      const buffered: string[] = [];
      let snapshotSent = false;
      let closed = false;

      const unsubscribe = await hub.subscribe(channel, (message) => {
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
        void unsubscribe();
      };

      request.raw.off('close', onEarlyClose);
      request.raw.on('close', cleanup);
    },
  );
};
