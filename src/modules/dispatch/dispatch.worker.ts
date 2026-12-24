import { Worker, type Job } from 'bullmq';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { Env } from '../../config/env.js';
import { pruneOfflineRiders } from '../riders/riders.location.js';
import {
  DISPATCH_QUEUE_NAME,
  parseRedisConnection,
  type DispatchJobData,
  type DispatchProducer,
} from './dispatch.queue.js';
import {
  dispatchOrderToNearestRider,
  handleOfferTimeout,
  sweepUnassignedReadyOrders,
} from './dispatch.service.js';

export interface DispatchWorkerRuntime {
  worker: Worker<DispatchJobData>;
  close(): Promise<void>;
}

export function startDispatchWorker(deps: {
  env: Env;
  pool: Pool;
  redis: Redis;
  producer: DispatchProducer;
}): DispatchWorkerRuntime {
  const worker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job: Job<DispatchJobData>) => {
      if (job.data.type === 'dispatch-order') {
        await dispatchOrderToNearestRider(
          deps.pool,
          deps.redis,
          deps.env,
          deps.producer,
          job.data.orderId,
          job.data.retryCount ?? 0,
        );
        return;
      }

      if (job.data.type === 'offer-timeout') {
        await handleOfferTimeout(deps.pool, deps.producer, {
          offerId: job.data.offerId,
          orderId: job.data.orderId,
          riderId: job.data.riderId,
        });
      }
    },
    {
      connection: parseRedisConnection(deps.env.REDIS_URL),
      concurrency: 10,
    },
  );

  const sweepInterval = setInterval(() => {
    void pruneOfflineRiders(deps.redis, deps.env.RIDER_OFFLINE_SECONDS).catch((err) => {
      console.error('Offline rider sweep failed:', err);
    });
    void sweepUnassignedReadyOrders(deps.pool, deps.producer).catch((err) => {
      console.error('Unassigned READY order sweep failed:', err);
    });
  }, 15_000);
  sweepInterval.unref();

  return {
    worker,
    async close(): Promise<void> {
      clearInterval(sweepInterval);
      await worker.close();
    },
  };
}
