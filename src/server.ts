import { loadEnv } from './config/env.js';
import { createDbPool } from './shared/db/pool.js';
import { runDatabaseMigrations } from './shared/db/migrate.js';
import { createRedisClient } from './shared/redis/client.js';
import { buildApp } from './shared/http/app.js';
import { createDispatchQueue } from './modules/dispatch/dispatch.queue.js';
import { seedDemoUsers } from './modules/auth/auth.service.js';
import {
  startDispatchWorker,
  type DispatchWorkerRuntime,
} from './modules/dispatch/dispatch.worker.js';
import {
  invalidateRiderTrackingCache,
  publishOrderTrackingUpdate,
  publishTrackingForRiderMovement,
} from './modules/tracking/tracking.service.js';
import { removeRiderCachedOffers } from './modules/dispatch/dispatch.service.js';

async function main(): Promise<void> {
  const env = loadEnv();
  if (env.AUTO_MIGRATE) {
    await runDatabaseMigrations(env.DATABASE_URL);
  }

  const pool = createDbPool(env.DATABASE_URL, env.PG_POOL_MAX);
  if (env.SEED_DEMO_USERS) {
    await seedDemoUsers(pool, env);
  }
  const redis = createRedisClient(env.REDIS_URL);
  const dispatchQueue = createDispatchQueue(env.REDIS_URL);

  let embeddedWorker: DispatchWorkerRuntime | null = null;
  if (env.ENABLE_EMBEDDED_WORKER) {
    embeddedWorker = startDispatchWorker({ env, pool, redis, producer: dispatchQueue });
  }

  const app = await buildApp({
    env,
    pool,
    redis,
    orderHooks: {
      onOrderReady: async (orderId, coords) => {
        await dispatchQueue.enqueueDispatchOrder(orderId, 0, 0, coords);
      },
      onOrderStatusChanged: (order, cancelledOffers) => {
        void invalidateRiderTrackingCache(redis, order.rider_id);
        if (cancelledOffers && cancelledOffers.length > 0) {
          void removeRiderCachedOffers(redis, cancelledOffers);
        }
        void publishOrderTrackingUpdate(
          pool,
          redis,
          order.id,
          env.RIDER_OFFLINE_SECONDS,
          'status',
        ).catch((err) => {
          console.error('Failed to publish tracking status change:', err);
        });
        return Promise.resolve();
      },
    },
    riderLocationHooks: {
      onRiderLocationUpdated: (event) => {
        setImmediate(() => {
          void publishTrackingForRiderMovement(pool, redis, event).catch((err) => {
            console.error('Failed to publish tracking movement:', err);
          });
        });
        return Promise.resolve();
      },
    },
  });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down HTTP server');
    await app.close();
    if (embeddedWorker) {
      await embeddedWorker.close();
    }
    await dispatchQueue.close();
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: env.PORT, host: env.HOST });
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
