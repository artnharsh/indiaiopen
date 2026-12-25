import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { signActorToken } from '../../src/shared/auth/jwt.js';
import { buildApp } from '../../src/shared/http/app.js';

describe('Env-Toggleable Rate Limiting (Bonus) & Root Info', () => {
  it('enforces per-actor 429 RATE_LIMIT_EXCEEDED when RATE_LIMIT_ENABLED=true', async () => {
    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_MAX: '2',
      RATE_LIMIT_WINDOW_MS: '60000',
    });

    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    } as unknown as Pool;
    const redis = { ping: vi.fn().mockResolvedValue('PONG') } as unknown as Redis;
    const app = await buildApp({ env, pool, redis });

    const tokenA = signActorToken(
      { id: '11111111-1111-4111-8111-111111111111', role: 'customer' },
      env,
    );
    const tokenB = signActorToken(
      { id: '22222222-2222-4222-8222-222222222222', role: 'customer' },
      env,
    );

    const r1 = await app.inject({
      method: 'GET',
      url: '/api/orders/33333333-3333-4333-8333-333333333333',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const r2 = await app.inject({
      method: 'GET',
      url: '/api/orders/33333333-3333-4333-8333-333333333333',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const r3 = await app.inject({
      method: 'GET',
      url: '/api/orders/33333333-3333-4333-8333-333333333333',
      headers: { authorization: `Bearer ${tokenA}` },
    });

    expect(r1.statusCode).toBe(404);
    expect(r2.statusCode).toBe(404);
    expect(r3.statusCode).toBe(429);
    expect(r3.json().error.code).toBe('RATE_LIMIT_EXCEEDED');

    // Different actor has an independent bucket even from same IP
    const otherActor = await app.inject({
      method: 'GET',
      url: '/api/orders/33333333-3333-4333-8333-333333333333',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(otherActor.statusCode).toBe(404);

    // Health and root endpoints are exempted
    const root = await app.inject({ method: 'GET', url: '/' });
    expect(root.statusCode).toBe(200);
    expect(root.json()).toMatchObject({ service: 'Tomato Live', docs: '/docs' });

    await app.close();
  });

  it('bypasses rate limiting cleanly when RATE_LIMIT_ENABLED=false', async () => {
    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      RATE_LIMIT_ENABLED: 'false',
      RATE_LIMIT_MAX: '1',
      RATE_LIMIT_WINDOW_MS: '60000',
    });

    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    } as unknown as Pool;
    const redis = { ping: vi.fn().mockResolvedValue('PONG') } as unknown as Redis;
    const app = await buildApp({ env, pool, redis });

    const token = signActorToken(
      { id: '11111111-1111-4111-8111-111111111111', role: 'customer' },
      env,
    );

    for (let i = 0; i < 4; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/orders/33333333-3333-4333-8333-333333333333',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(404);
    }

    await app.close();
  });

  it('separates unauthenticated IP rate-limit buckets via x-forwarded-for behind proxy', async () => {
    const env = loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
      REDIS_URL: 'redis://localhost:6379',
      JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_MAX: '2',
      RATE_LIMIT_WINDOW_MS: '60000',
    });

    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    } as unknown as Pool;
    const redis = { ping: vi.fn().mockResolvedValue('PONG') } as unknown as Redis;
    const app = await buildApp({ env, pool, redis });

    const r1 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.1' },
      payload: { email: 'a@example.com', password: 'wrong' },
    });
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.1' },
      payload: { email: 'a@example.com', password: 'wrong' },
    });
    const r3 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.1' },
      payload: { email: 'a@example.com', password: 'wrong' },
    });
    const otherIp = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.2' },
      payload: { email: 'b@example.com', password: 'wrong' },
    });

    expect(r1.statusCode).toBe(401);
    expect(r2.statusCode).toBe(401);
    expect(r3.statusCode).toBe(429);
    expect(otherIp.statusCode).toBe(401);

    await app.close();
  });
});
