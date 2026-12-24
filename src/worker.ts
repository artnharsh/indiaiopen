import { loadEnv } from './config/env.js';
import { createDbPool } from './shared/db/pool.js';
import { runDatabaseMigrations } from './shared/db/migrate.js';
import { createRedisClient } from './shared/redis/client.js';
import { createDispatchQueue } from './modules/dispatch/dispatch.queue.js';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker.js';

async function main(): Promise<void> {
  const env = loadEnv();
  if (env.AUTO_MIGRATE) {
    await runDatabaseMigrations(env.DATABASE_URL);
  }

  const pool = createDbPool(env.DATABASE_URL, env.PG_POOL_MAX);
  const redis = createRedisClient(env.REDIS_URL);
  const producer = createDispatchQueue(env.REDIS_URL);

  const runtime = startDispatchWorker({ env, pool, redis, producer });

  runtime.worker.on('failed', (job, err) => {
    console.error(`Dispatch job ${job?.id ?? 'unknown'} failed:`, err);
  });

  console.log('Tomato Live dispatch worker listening on BullMQ queue...');

  const shutdown = async (signal: string) => {
    console.log(`Shutting down dispatch worker (${signal})...`);
    await runtime.close();
    await producer.close();
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start dispatch worker:', err);
  process.exit(1);
});
