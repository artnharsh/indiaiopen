import { Queue } from 'bullmq';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export type DispatchJobData =
  | {
      type: 'dispatch-order';
      orderId: string;
      retryCount?: number;
    }
  | {
      type: 'offer-timeout';
      offerId: string;
      orderId: string;
      riderId: string;
    };

export interface DispatchProducer {
  enqueueDispatchOrder(orderId: string, delayMs?: number, retryCount?: number): Promise<void>;
  enqueueOfferTimeout(
    offerId: string,
    orderId: string,
    riderId: string,
    delayMs: number,
  ): Promise<void>;
  close(): Promise<void>;
}

export function parseRedisConnection(redisUrl: string): {
  host: string;
  port: number;
  password?: string;
  username?: string;
  db?: number;
} {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 6379,
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.pathname && url.pathname.length > 1
      ? { db: Number(url.pathname.slice(1)) || 0 }
      : {}),
  };
}

export function createDispatchQueue(redisUrl: string): DispatchProducer {
  const queue = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
    connection: parseRedisConnection(redisUrl),
    defaultJobOptions: {
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });

  return {
    async enqueueDispatchOrder(orderId: string, delayMs = 0, retryCount = 0): Promise<void> {
      await queue.add(
        'dispatch-order',
        { type: 'dispatch-order', orderId, retryCount },
        delayMs > 0 ? { delay: delayMs } : undefined,
      );
    },

    async enqueueOfferTimeout(
      offerId: string,
      orderId: string,
      riderId: string,
      delayMs: number,
    ): Promise<void> {
      await queue.add(
        'offer-timeout',
        { type: 'offer-timeout', offerId, orderId, riderId },
        { delay: delayMs, jobId: `offer-timeout:${offerId}` },
      );
    },

    async close(): Promise<void> {
      await queue.close();
    },
  };
}
