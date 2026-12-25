import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { buildApp } from '../../src/shared/http/app.js';
import { redactRequestUrl } from '../../src/shared/logger/logger.js';

function createMockDeps(enableEvalHooks = true) {
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
    REDIS_URL: 'redis://localhost:6379',
    JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
    PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    ENABLE_EVAL_HOOKS: enableEvalHooks ? 'true' : 'false',
  });

  const mockClient = {
    query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    release: vi.fn(),
  };

  const pool = {
    query: vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }], rowCount: 1 }),
    connect: vi.fn().mockResolvedValue(mockClient),
  } as unknown as Pool;

  const redis = {
    ping: vi.fn().mockResolvedValue('PONG'),
  } as unknown as Redis;

  return { env, pool, redis };
}

describe('HTTP Foundation, Error Envelope & Eval Hooks', () => {
  it('returns consistent JSON error envelope on 404', async () => {
    const app = await buildApp(createMockDeps());
    const res = await app.inject({ method: 'GET', url: '/api/nonexistent' });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.error.code).toBe('NOT_FOUND');
    expect(typeof body.error.message).toBe('string');
    await app.close();
  });

  it('returns 400 VALIDATION_ERROR for invalid /api/eval/actors payload', async () => {
    const app = await buildApp(createMockDeps(true));
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: -1 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    await app.close();
  });

  it('returns 404 EVAL_HOOKS_DISABLED when ENABLE_EVAL_HOOKS is false', async () => {
    const app = await buildApp(createMockDeps(false));
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('EVAL_HOOKS_DISABLED');
    await app.close();
  });

  it('seeds actors and returns exact schema when ENABLE_EVAL_HOOKS is true', async () => {
    const app = await buildApp(createMockDeps(true));
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 2,
        restaurants: 1,
        customers: 3,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.riders).toHaveLength(2);
    expect(body.riders[0]).toMatchObject({ capacity: 2 });
    expect(typeof body.riders[0].token).toBe('string');
    expect(body.restaurants).toHaveLength(1);
    expect(body.customers).toHaveLength(3);
    await app.close();
  });

  it('serves OpenAPI UI at /docs', async () => {
    const app = await buildApp(createMockDeps(true));
    const res = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.statusCode).toBe(200);
    expect(res.json().openapi).toBe('3.0.3');
    await app.close();
  });

  it('redacts token query parameter from logged request URLs', () => {
    expect(redactRequestUrl('/api/orders/123/track?token=eyJhbGci.secret.sig&foo=bar')).toBe(
      '/api/orders/123/track?token=[REDACTED]&foo=bar',
    );
    expect(redactRequestUrl('/api/riders/123/offers/stream?foo=1&token=abc.def.ghi')).toBe(
      '/api/riders/123/offers/stream?foo=1&token=[REDACTED]',
    );
    expect(redactRequestUrl('/api/orders/123')).toBe('/api/orders/123');
  });

  it('requires PAYMENT_WEBHOOK_SECRET in environment without falling back to a default', () => {
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
        REDIS_URL: 'redis://localhost:6379',
        JWT_SECRET: 'prod-jwt-secret-at-least-16-chars',
      }),
    ).toThrow(/PAYMENT_WEBHOOK_SECRET/);
  });
});
