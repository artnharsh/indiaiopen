import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { signActorToken } from '../../src/shared/auth/jwt.js';
import { buildApp } from '../../src/shared/http/app.js';
import {
  acceptDispatchOffer,
  dispatchOrderToNearestRider,
  getActiveRiderOffers,
  handleOfferTimeout,
  releaseOfflinePrePickupOrders,
  sweepUnassignedReadyOrders,
} from '../../src/modules/dispatch/dispatch.service.js';
import {
  parseRedisConnection,
  type DispatchProducer,
} from '../../src/modules/dispatch/dispatch.queue.js';
import { AppError } from '../../src/shared/errors/app-error.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
});

describe('Dispatch Offers & Concurrency Guards (M4)', () => {
  it('GET /api/riders/:id/offers returns exact contract and enforces ownership', async () => {
    const riderId = '11111111-1111-4111-8111-111111111111';
    const otherId = '22222222-2222-4222-8222-222222222222';
    const offerId = '33333333-3333-4333-8333-333333333333';
    const orderId = '44444444-4444-4444-8444-444444444444';

    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [{ offer_id: offerId, order_id: orderId }],
        rowCount: 1,
      }),
      connect: vi.fn(),
    } as unknown as Pool;
    const redis = { ping: vi.fn() } as unknown as Redis;
    const app = await buildApp({ env: testEnv, pool, redis });

    const token = signActorToken({ id: riderId, role: 'rider' }, testEnv);

    const forbidden = await app.inject({
      method: 'GET',
      url: `/api/riders/${otherId}/offers`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(forbidden.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'GET',
      url: `/api/riders/${riderId}/offers`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      offers: [{ offer_id: offerId, order_id: orderId }],
    });

    await app.close();
  });

  it('rejects late offer acceptance after 30s timeout even before worker sweeps', async () => {
    const riderId = '11111111-1111-4111-8111-111111111111';
    const offerId = '33333333-3333-4333-8333-333333333333';

    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            outcome: 'EXPIRED',
            offer_status: 'EXPIRED',
            order_json: null,
            cancelled_offers: null,
          },
        ],
        rowCount: 1,
      }),
      connect: vi.fn(),
    } as unknown as Pool;

    await expect(acceptDispatchOffer(pool, riderId, offerId)).rejects.toThrowError(/expired/);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('fast_accept_dispatch_offer'), [
      riderId,
      offerId,
    ]);
  });

  it('rejects offer acceptance when rider is at capacity', async () => {
    const riderId = '11111111-1111-4111-8111-111111111111';
    const offerId = '33333333-3333-4333-8333-333333333333';

    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            outcome: 'CAPACITY_EXCEEDED',
            offer_status: 'PENDING',
            order_json: null,
            cancelled_offers: null,
          },
        ],
        rowCount: 1,
      }),
      connect: vi.fn(),
    } as unknown as Pool;

    await expect(acceptDispatchOffer(pool, riderId, offerId)).rejects.toBeInstanceOf(AppError);
  });

  it('handleOfferTimeout expires PENDING offer and re-enqueues dispatch; skips ACCEPTED offer', async () => {
    const producer: DispatchProducer = {
      enqueueDispatchOrder: vi.fn().mockResolvedValue(undefined),
      enqueueOfferTimeout: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const clientPending = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('UPDATE dispatch_offers')) return { rows: [{ id: 'o1' }], rowCount: 1 };
        if (sql.includes('SELECT status, rider_id FROM orders')) {
          return { rows: [{ status: 'READY', rider_id: null }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const pool1 = { connect: vi.fn().mockResolvedValue(clientPending) } as unknown as Pool;

    const res1 = await handleOfferTimeout(pool1, producer, {
      offerId: 'o1',
      orderId: 'ord1',
      riderId: 'r1',
    });
    expect(res1).toEqual({ expired: true, reEnqueued: true });
    expect(producer.enqueueDispatchOrder).toHaveBeenCalledWith('ord1', 0, 0);

    const clientAccepted = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('UPDATE dispatch_offers')) return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    const pool2 = { connect: vi.fn().mockResolvedValue(clientAccepted) } as unknown as Pool;

    const res2 = await handleOfferTimeout(pool2, producer, {
      offerId: 'o2',
      orderId: 'ord2',
      riderId: 'r2',
    });
    expect(res2).toEqual({ expired: false, reEnqueued: false });
  });

  it('serves active rider offers from Redis cache when synced and filters expired entries', async () => {
    const riderId = '11111111-1111-4111-8111-111111111111';
    const pool = { query: vi.fn() } as unknown as Pool;
    const futureExp = Date.now() + 20_000;
    const pastExp = Date.now() - 5_000;

    const redis = {
      get: vi.fn().mockResolvedValue('1'),
      hgetall: vi.fn().mockResolvedValue({
        'offer-valid': `order-1|${futureExp}`,
        'offer-stale': `order-2|${pastExp}`,
      }),
      hdel: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;

    const offers = await getActiveRiderOffers(pool, riderId, redis);
    expect(offers).toEqual([{ offer_id: 'offer-valid', order_id: 'order-1' }]);
    expect(pool.query).not.toHaveBeenCalled();
    expect(redis.hdel).toHaveBeenCalledWith(`rider:offers:${riderId}`, 'offer-stale');
  });

  it('enables TLS for rediss:// URLs in parseRedisConnection and disables it for redis://', () => {
    const plain = parseRedisConnection('redis://localhost:6379/0');
    expect(plain).toMatchObject({ host: 'localhost', port: 6379, db: 0 });
    expect((plain as { tls?: unknown }).tls).toBeUndefined();

    const tlsConn = parseRedisConnection('rediss://user:pass@redis.example.com:6380/2');
    expect(tlsConn).toMatchObject({
      host: 'redis.example.com',
      port: 6380,
      username: 'user',
      password: 'pass',
      db: 2,
      tls: { servername: 'redis.example.com' },
    });
  });

  it('does not enqueue delayed retry chains when no rider is available (relies on sweeper)', async () => {
    const producer: DispatchProducer = {
      enqueueDispatchOrder: vi.fn().mockResolvedValue(undefined),
      enqueueOfferTimeout: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('fast_dispatch_offer')) {
          return {
            rows: [
              {
                outcome: 'NO_RIDER_AVAILABLE',
                offer_id: null,
                rider_id: null,
                expires_at_ms: null,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as Pool;
    const redis = {
      eval: vi.fn().mockResolvedValue(['r-1', '0.5', '77.5946', '12.9716', String(Date.now())]),
    } as unknown as Redis;

    const result = await dispatchOrderToNearestRider(
      pool,
      redis,
      testEnv,
      producer,
      'ord-no-rider',
      0,
      { lat: 12.9716, lng: 77.5946 },
    );

    expect(result).toEqual({ outcome: 'NO_RIDER_AVAILABLE' });
    expect(producer.enqueueDispatchOrder).not.toHaveBeenCalled();
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('NOT EXISTS'),
      expect.arrayContaining(['ord-no-rider']),
    );
  });

  it('releases pre-pickup READY order when assigned rider goes silent >= 60s and re-enqueues dispatch', async () => {
    const producer: DispatchProducer = {
      enqueueDispatchOrder: vi.fn().mockResolvedValue(undefined),
      enqueueOfferTimeout: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('UPDATE orders')) {
          return { rows: [{ id: 'ord-stale' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [{ id: 'ord-stale', rider_id: 'rider-offline' }],
        rowCount: 1,
      }),
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool;
    const redis = {
      zmscore: vi.fn().mockResolvedValue([String(Date.now() - 120_000)]),
      del: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;

    const released = await releaseOfflinePrePickupOrders(pool, redis, producer, 60);
    expect(released).toBe(1);
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining(`UPDATE dispatch_offers SET status = 'CANCELLED'`),
      ['ord-stale'],
    );
    expect(producer.enqueueDispatchOrder).toHaveBeenCalledWith('ord-stale', 0, 0);
  });

  it('publishes a cleared rider_id tracking event when releasing an offline pre-pickup rider', async () => {
    const producer: DispatchProducer = {
      enqueueDispatchOrder: vi.fn().mockResolvedValue(undefined),
      enqueueOfferTimeout: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('UPDATE orders')) {
          return { rows: [{ id: 'ord-sse' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM orders o')) {
          return {
            rows: [
              {
                id: 'ord-sse',
                customer_id: 'cust-1',
                restaurant_id: 'rest-1',
                rider_id: null,
                status: 'READY',
                delivery_lat: 12.98,
                delivery_lng: 77.6,
                rest_lat: 12.97,
                rest_lng: 77.59,
                updated_at: new Date(),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [{ id: 'ord-sse', rider_id: 'rider-offline' }], rowCount: 1 };
      }),
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool;
    const redis = {
      zmscore: vi.fn().mockResolvedValue([String(Date.now() - 120_000)]),
      del: vi.fn().mockResolvedValue(1),
      publish: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;

    const released = await releaseOfflinePrePickupOrders(pool, redis, producer, 60);
    expect(released).toBe(1);
    expect(redis.publish).toHaveBeenCalledWith(
      'order:track:ord-sse',
      expect.stringContaining('"rider_id":null'),
    );
  });

  it('prioritizes unattempted READY orders over older unservable orders during sweep', async () => {
    const producer: DispatchProducer = {
      enqueueDispatchOrder: vi.fn().mockResolvedValue(undefined),
      enqueueOfferTimeout: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const client = {
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [{ id: 'ord-new-1' }], rowCount: 1 }),
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Pool;

    await sweepUnassignedReadyOrders(pool, producer);

    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining(`event_type = 'DISPATCH_NO_RIDER_AVAILABLE'`),
    );
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('LIMIT 1000'));
    expect(producer.enqueueDispatchOrder).toHaveBeenCalledWith('ord-new-1', 0, 0);
  });
});
