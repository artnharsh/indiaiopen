import { loadEnv } from './config/env.js';
import { createDbPool } from './shared/db/pool.js';
import { createRedisClient } from './shared/redis/client.js';
import { buildApp } from './shared/http/app.js';
import { createDispatchQueue } from './modules/dispatch/dispatch.queue.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const pool = createDbPool(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);
  const dispatchQueue = createDispatchQueue(env.REDIS_URL);

  const app = await buildApp({
    env,
    pool,
    redis,
    orderHooks: {
      onOrderReady: async (orderId) => {
        await dispatchQueue.enqueueDispatchOrder(orderId);
      },
    },
  });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down HTTP server');
    await app.close();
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
