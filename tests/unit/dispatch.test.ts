import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { signActorToken } from '../../src/shared/auth/jwt.js';
import { buildApp } from '../../src/shared/http/app.js';
import {
  acceptDispatchOffer,
  getActiveRiderOffers,
  handleOfferTimeout,
} from '../../src/modules/dispatch/dispatch.service.js';
import type { DispatchProducer } from '../../src/modules/dispatch/dispatch.queue.js';
import { AppError } from '../../src/shared/errors/app-error.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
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
});
