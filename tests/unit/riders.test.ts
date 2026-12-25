import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { signActorToken } from '../../src/shared/auth/jwt.js';
import { buildApp } from '../../src/shared/http/app.js';
import {
  findNearbyOnlineRiders,
  getRiderLocation,
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_KEY,
} from '../../src/modules/riders/riders.location.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
  RIDER_OFFLINE_SECONDS: '60',
});

describe('Rider Location Store (M3)', () => {
  it('writes GPS ping via Redis pipeline and enforces rider ownership', async () => {
    const pipeline = {
      geoadd: vi.fn().mockReturnThis(),
      zadd: vi.fn().mockReturnThis(),
      hset: vi.fn().mockReturnThis(),
      expire: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    };
    const redis = {
      ping: vi.fn().mockResolvedValue('PONG'),
      pipeline: vi.fn().mockReturnValue(pipeline),
    } as unknown as Redis;
    const pool = { query: vi.fn(), connect: vi.fn() } as unknown as Pool;
    const onRiderLocationUpdated = vi.fn().mockResolvedValue(undefined);

    const app = await buildApp({
      env: testEnv,
      pool,
      redis,
      riderLocationHooks: { onRiderLocationUpdated },
    });

    const riderId = '11111111-1111-4111-8111-111111111111';
    const otherRiderId = '22222222-2222-4222-8222-222222222222';
    const riderToken = signActorToken({ id: riderId, role: 'rider' }, testEnv);

    const forbidden = await app.inject({
      method: 'POST',
      url: `/api/riders/${otherRiderId}/location`,
      headers: { authorization: `Bearer ${riderToken}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });
    expect(forbidden.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'POST',
      url: `/api/riders/${riderId}/location`,
      headers: { authorization: `Bearer ${riderToken}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      rider_id: riderId,
      lat: 12.9716,
      lng: 77.5946,
      online: true,
    });
    expect(pipeline.geoadd).toHaveBeenCalledWith(RIDERS_GEO_KEY, 77.5946, 12.9716, riderId);
    expect(pipeline.zadd).toHaveBeenCalledWith(RIDERS_LAST_SEEN_KEY, expect.any(Number), riderId);
    expect(pipeline.expire).toHaveBeenCalledWith(`rider:pos:${riderId}`, 120);
    expect(onRiderLocationUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ riderId, lat: 12.9716, lng: 77.5946 }),
    );

    await app.close();
  });

  it('filters out riders silent >= 60 seconds and prunes stale entries', async () => {
    const nowMs = 1_700_000_100_000;
    const pipeline = {
      zrem: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    };
    const redis = {
      geosearch: vi.fn().mockResolvedValue([
        ['rider-fresh', '0.4', ['77.595', '12.972']],
        ['rider-stale', '0.2', ['77.594', '12.971']],
      ]),
      zmscore: vi.fn().mockResolvedValue([String(nowMs - 10_000), String(nowMs - 65_000)]),
      pipeline: vi.fn().mockReturnValue(pipeline),
    } as unknown as Redis;

    const nearby = await findNearbyOnlineRiders(redis, {
      lat: 12.9716,
      lng: 77.5946,
      radiusKm: 5,
      offlineSeconds: 60,
      nowMs,
    });

    expect(nearby).toEqual([
      {
        riderId: 'rider-fresh',
        distanceKm: 0.4,
        lat: 12.972,
        lng: 77.595,
        lastSeenMs: nowMs - 10_000,
      },
    ]);
    expect(pipeline.zrem).toHaveBeenCalledWith(RIDERS_GEO_KEY, 'rider-stale');
    expect(pipeline.zrem).toHaveBeenCalledWith(RIDERS_LAST_SEEN_KEY, 'rider-stale');
  });

  it('marks rider offline in getRiderLocation after 60 seconds of inactivity', async () => {
    const nowMs = 1_700_000_100_000;
    const redis = {
      zscore: vi.fn().mockResolvedValue(String(nowMs - 61_000)),
      hgetall: vi.fn().mockResolvedValue({
        lat: '12.9716',
        lng: '77.5946',
        updated_at: String(nowMs - 61_000),
      }),
    } as unknown as Redis;

    const snap = await getRiderLocation(redis, 'r-1', 60, nowMs);
    expect(snap).toMatchObject({ rider_id: 'r-1', online: false });
  });

  it('uses Redis Lua fast-path in findNearbyOnlineRiders and enforces RBAC on /offers/stream', async () => {
    const nowMs = 1_700_000_100_000;
    const redisLua = {
      eval: vi
        .fn()
        .mockResolvedValue(['rider-1', '0.3', '77.595', '12.972', String(nowMs - 5_000)]),
      ping: vi.fn().mockResolvedValue('PONG'),
    } as unknown as Redis;

    const nearby = await findNearbyOnlineRiders(redisLua, {
      lat: 12.9716,
      lng: 77.5946,
      radiusKm: 5,
      offlineSeconds: 60,
      nowMs,
    });
    expect(nearby).toEqual([
      {
        riderId: 'rider-1',
        distanceKm: 0.3,
        lat: 12.972,
        lng: 77.595,
        lastSeenMs: nowMs - 5_000,
      },
    ]);

    const pool = { query: vi.fn() } as unknown as Pool;
    const app = await buildApp({ env: testEnv, pool, redis: redisLua });
    const riderA = '11111111-1111-4111-8111-111111111111';
    const riderB = '22222222-2222-4222-8222-222222222222';
    const tokenA = signActorToken({ id: riderA, role: 'rider' }, testEnv);

    const noAuth = await app.inject({
      method: 'GET',
      url: `/api/riders/${riderA}/offers/stream`,
    });
    expect(noAuth.statusCode).toBe(401);

    const forbidden = await app.inject({
      method: 'GET',
      url: `/api/riders/${riderB}/offers/stream?token=${tokenA}`,
    });
    expect(forbidden.statusCode).toBe(403);

    await app.close();
  });
});
