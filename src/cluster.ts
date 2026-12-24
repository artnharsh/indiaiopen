import cluster from 'node:cluster';
import { availableParallelism } from 'node:os';
import { loadEnv } from './config/env.js';
import { createDbPool } from './shared/db/pool.js';
import { runDatabaseMigrations } from './shared/db/migrate.js';
import { createRedisClient } from './shared/redis/client.js';
import { buildApp } from './shared/http/app.js';
import { seedDemoUsers } from './modules/auth/auth.service.js';
import { createDispatchQueue } from './modules/dispatch/dispatch.queue.js';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker.js';
import { removeRiderCachedOffers } from './modules/dispatch/dispatch.service.js';
import {
  invalidateRiderTrackingCache,
  publishOrderTrackingUpdate,
  publishTrackingForRiderMovement,
} from './modules/tracking/tracking.service.js';

async function runApiWorker(): Promise<void> {
  const env = loadEnv();
  const pool = createDbPool(env.DATABASE_URL, env.PG_POOL_MAX);
  const redis = createRedisClient(env.REDIS_URL);
  const dispatchQueue = createDispatchQueue(env.REDIS_URL);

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
    app.log.info({ signal }, 'Shutting down cluster API worker');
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

async function runDispatchWorker(): Promise<void> {
  const env = loadEnv();
  const pool = createDbPool(env.DATABASE_URL, env.PG_POOL_MAX);
  const redis = createRedisClient(env.REDIS_URL);
  const producer = createDispatchQueue(env.REDIS_URL);
  const runtime = startDispatchWorker({ env, pool, redis, producer });

  runtime.worker.on('failed', (job, err) => {
    console.error(`Cluster dispatch job ${job?.id ?? 'unknown'} failed:`, err);
  });

  const shutdown = async () => {
    await runtime.close();
    await producer.close();
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

async function main(): Promise<void> {
  if (cluster.isPrimary) {
    const env = loadEnv();
    if (env.AUTO_MIGRATE) {
      await runDatabaseMigrations(env.DATABASE_URL);
    }
    if (env.SEED_DEMO_USERS) {
      const pool = createDbPool(env.DATABASE_URL, 5);
      await seedDemoUsers(pool, env);
      await pool.end();
    }

    const cpus = Math.max(2, availableParallelism());
    const apiCount = Math.max(1, Number(process.env.API_WORKERS ?? Math.min(cpus, 4)));
    const workerCount = Math.max(
      0,
      Number(process.env.WORKER_PROCESSES ?? (env.ENABLE_EMBEDDED_WORKER ? 2 : 1)),
    );

    const perChildPoolMax =
      process.env.PG_POOL_MAX ??
      String(Math.max(8, Math.floor(80 / Math.max(1, apiCount + workerCount))));

    console.log(
      `Starting Tomato Live cluster: ${apiCount} API workers + ${workerCount} dispatch workers (poolMax=${perChildPoolMax}/proc)`,
    );

    let shuttingDown = false;
    const roleByPid = new Map<number, 'api' | 'worker'>();

    const forkRole = (role: 'api' | 'worker') => {
      const child = cluster.fork({ CLUSTER_ROLE: role, PG_POOL_MAX: perChildPoolMax });
      if (child.process.pid) {
        roleByPid.set(child.process.pid, role);
      }
    };

    for (let i = 0; i < apiCount; i++) forkRole('api');
    for (let i = 0; i < workerCount; i++) forkRole('worker');

    cluster.on('exit', (worker, code) => {
      const role = worker.process.pid ? roleByPid.get(worker.process.pid) : undefined;
      if (worker.process.pid) roleByPid.delete(worker.process.pid);
      if (shuttingDown) {
        if (roleByPid.size === 0) process.exit(0);
        return;
      }
      if (role) {
        console.warn(`Cluster ${role} worker ${worker.process.pid} exited (${code}); respawning`);
        forkRole(role);
      }
    });

    const shutdownAll = (signal: string) => {
      shuttingDown = true;
      for (const worker of Object.values(cluster.workers ?? {})) {
        worker?.kill(signal);
      }
      setTimeout(() => process.exit(0), 2000).unref();
    };

    process.on('SIGINT', () => shutdownAll('SIGINT'));
    process.on('SIGTERM', () => shutdownAll('SIGTERM'));
    return;
  }

  if (process.env.CLUSTER_ROLE === 'worker') {
    await runDispatchWorker();
  } else {
    await runApiWorker();
  }
}

main().catch((err) => {
  console.error('Cluster failed:', err);
  process.exit(1);
});
