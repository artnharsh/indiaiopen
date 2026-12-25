import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { signActorToken } from '../../src/shared/auth/jwt.js';
import { buildApp } from '../../src/shared/http/app.js';
import { computeOrderEtaSeconds } from '../../src/modules/tracking/tracking.eta.js';
import {
  getOrderTrackingSnapshot,
  invalidateRiderTrackingCache,
  orderTrackChannel,
  publishTrackingForRiderMovement,
} from '../../src/modules/tracking/tracking.service.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
});

describe('Live Tracking & Dynamic ETA (M5)', () => {
  it('decreases ETA dynamically as rider moves closer to dropoff during PICKED_UP', () => {
    const farEta = computeOrderEtaSeconds({
      status: 'PICKED_UP',
      restaurantLat: 12.9716,
      restaurantLng: 77.5946,
      deliveryLat: 12.9916,
      deliveryLng: 77.6146,
      riderLat: 12.9716,
      riderLng: 77.5946,
      hasRider: true,
    });

    const nearEta = computeOrderEtaSeconds({
      status: 'PICKED_UP',
      restaurantLat: 12.9716,
      restaurantLng: 77.5946,
      deliveryLat: 12.9916,
      deliveryLng: 77.6146,
      riderLat: 12.9896,
      riderLng: 77.6126,
      hasRider: true,
    });

    const deliveredEta = computeOrderEtaSeconds({
      status: 'DELIVERED',
      restaurantLat: 12.9716,
      restaurantLng: 77.5946,
      deliveryLat: 12.9916,
      deliveryLng: 77.6146,
      riderLat: 12.9916,
      riderLng: 77.6146,
      hasRider: true,
    });

    expect(farEta).toBeGreaterThan(nearEta);
    expect(nearEta).toBeGreaterThan(0);
    expect(deliveredEta).toBe(0);
  });

  it('publishes live location and updated ETA to Redis Pub/Sub for active rider orders', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const riderId = '22222222-2222-4222-8222-222222222222';

    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            id: orderId,
            status: 'PICKED_UP',
            delivery_lat: 12.99,
            delivery_lng: 77.61,
            rest_lat: 12.97,
            rest_lng: 77.59,
          },
        ],
        rowCount: 1,
      }),
    } as unknown as Pool;

    const pipeline = {
      publish: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    };
    const redis = {
      pipeline: vi.fn().mockReturnValue(pipeline),
    } as unknown as Redis;

    await publishTrackingForRiderMovement(pool, redis, {
      riderId,
      lat: 12.98,
      lng: 77.6,
      updatedAtMs: 1_700_000_000_000,
    });

    expect(pipeline.publish).toHaveBeenCalledWith(
      orderTrackChannel(orderId),
      expect.stringContaining('"type":"location"'),
    );
    expect(pipeline.exec).toHaveBeenCalledOnce();
  });

  it('skips PostgreSQL lookup when rider active orders are cached in Redis', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const riderId = '22222222-2222-4222-8222-222222222222';
    const pool = { query: vi.fn() } as unknown as Pool;
    const pipeline = {
      publish: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    };
    const redis = {
      mget: vi.fn().mockResolvedValue([
        null,
        JSON.stringify([
          {
            id: orderId,
            status: 'PICKED_UP',
            delivery_lat: 12.99,
            delivery_lng: 77.61,
            rest_lat: 12.97,
            rest_lng: 77.59,
          },
        ]),
      ]),
      pipeline: vi.fn().mockReturnValue(pipeline),
    } as unknown as Redis;

    await publishTrackingForRiderMovement(pool, redis, {
      riderId,
      lat: 12.98,
      lng: 77.6,
      updatedAtMs: 1_700_000_000_000,
    });

    expect(pool.query).not.toHaveBeenCalled();
    expect(pipeline.publish).toHaveBeenCalledWith(
      orderTrackChannel(orderId),
      expect.stringContaining('"type":"location"'),
    );
  });

  it('skips PostgreSQL lookup when rider is cached idle in Redis', async () => {
    const pool = { query: vi.fn() } as unknown as Pool;
    const redis = {
      get: vi.fn().mockResolvedValue('1'),
      pipeline: vi.fn(),
    } as unknown as Redis;

    await publishTrackingForRiderMovement(pool, redis, {
      riderId: '22222222-2222-4222-8222-222222222222',
      lat: 12.98,
      lng: 77.6,
      updatedAtMs: 1_700_000_000_000,
    });

    expect(pool.query).not.toHaveBeenCalled();
  });

  it('rejects unauthorized SSE subscription for another customer order', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            id: orderId,
            customer_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            restaurant_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            rider_id: null,
            status: 'ACCEPTED',
            delivery_lat: 12.98,
            delivery_lng: 77.6,
            rest_lat: 12.97,
            rest_lng: 77.59,
            updated_at: new Date(),
          },
        ],
        rowCount: 1,
      }),
    } as unknown as Pool;
    const redis = { ping: vi.fn() } as unknown as Redis;
    const app = await buildApp({ env: testEnv, pool, redis });

    const otherToken = signActorToken(
      { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', role: 'customer' },
      testEnv,
    );

    const res = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}/track`,
      headers: { authorization: `Bearer ${otherToken}` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');

    const queryAuthRes = await app.inject({
      method: 'GET',
      url: `/api/orders/${orderId}/track?token=${otherToken}`,
    });
    expect(queryAuthRes.statusCode).toBe(403);
    expect(queryAuthRes.json().error.code).toBe('FORBIDDEN');

    await app.close();
  });

  it('redacts rider_location after order is DELIVERED', async () => {
    const orderId = '11111111-1111-4111-8111-111111111111';
    const customerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pool = {
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            id: orderId,
            customer_id: customerId,
            restaurant_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            rider_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
            status: 'DELIVERED',
            delivery_lat: 12.98,
            delivery_lng: 77.6,
            rest_lat: 12.97,
            rest_lng: 77.59,
            updated_at: new Date(),
          },
        ],
        rowCount: 1,
      }),
    } as unknown as Pool;

    const redis = {
      zscore: vi.fn().mockResolvedValue(String(Date.now())),
      hgetall: vi.fn().mockResolvedValue({
        lat: '12.985',
        lng: '77.605',
        updated_at: String(Date.now()),
      }),
    } as unknown as Redis;

    const snap = await getOrderTrackingSnapshot(pool, redis, orderId, 60, {
      id: customerId,
      role: 'customer',
    });

    expect(snap.status).toBe('DELIVERED');
    expect(snap.eta_seconds).toBe(0);
    expect(snap.rider_location).toBeNull();
  });

  it('does not cache rider as idle when accept invalidates cache during an in-flight GPS ping query', async () => {
    const riderId = '22222222-2222-4222-8222-222222222222';
    const kv = new Map<string, string>();

    const redis = {
      mget: vi.fn(async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null)),
      set: vi.fn(async (key: string, val: string) => {
        kv.set(key, val);
        return 'OK';
      }),
      del: vi.fn(async (...keys: string[]) => {
        for (const k of keys) kv.delete(k);
        return keys.length;
      }),
      incr: vi.fn(async (key: string) => {
        const next = Number(kv.get(key) ?? '0') + 1;
        kv.set(key, String(next));
        return next;
      }),
      expire: vi.fn().mockResolvedValue(1),
      eval: vi.fn(
        async (
          _lua: string,
          _numKeys: number,
          targetKey: string,
          verKey: string,
          expectedVer: string,
          val: string,
        ) => {
          const cur = kv.get(verKey) ?? '';
          if (cur === expectedVer) {
            kv.set(targetKey, val);
            return 'OK';
          }
          return 0;
        },
      ),
    } as unknown as Redis;

    let resumeQuery!: () => void;
    const pool = {
      query: vi.fn(
        () =>
          new Promise((resolve) => {
            resumeQuery = () => resolve({ rows: [], rowCount: 0 });
          }),
      ),
    } as unknown as Pool;

    const pingPromise = publishTrackingForRiderMovement(pool, redis, {
      riderId,
      lat: 12.98,
      lng: 77.6,
      updatedAtMs: 1_700_000_000_000,
    });

    await new Promise((r) => setTimeout(r, 10));
    await invalidateRiderTrackingCache(redis, riderId);
    resumeQuery();
    await pingPromise;

    expect(kv.get(`rider:idle:${riderId}`)).toBeUndefined();
  });
});
