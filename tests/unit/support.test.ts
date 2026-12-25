import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { signActorToken } from '../../src/shared/auth/jwt.js';
import { buildApp } from '../../src/shared/http/app.js';
import { classifyOrderDelay } from '../../src/modules/support/support.classifier.js';
import type { LlmRunner } from '../../src/modules/support/support.service.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
});

describe('Delay Classifier (M7 Ops)', () => {
  const now = 1_700_000_000_000;
  const isoAgo = (sec: number) => new Date(now - sec * 1000).toISOString();

  it('classifies AWAITING_PAYMENT, KITCHEN_DELAY, DISPATCH_TIMEOUT_CASCADE, and RIDER_OFFLINE_OR_STALE', () => {
    expect(
      classifyOrderDelay({
        status: 'PLACED',
        payment_status: 'PENDING',
        rider_id: null,
        rider_online: null,
        created_at: isoAgo(30),
        updated_at: isoAgo(30),
        ready_at: null,
        assigned_at: null,
        picked_up_at: null,
        pending_offers_count: 0,
        expired_offers_count: 0,
        no_rider_events_count: 0,
        nowMs: now,
      }).delay_reason,
    ).toBe('AWAITING_PAYMENT');

    expect(
      classifyOrderDelay({
        status: 'ACCEPTED',
        payment_status: 'SUCCEEDED',
        rider_id: null,
        rider_online: null,
        created_at: isoAgo(1200),
        updated_at: isoAgo(1200),
        ready_at: null,
        assigned_at: null,
        picked_up_at: null,
        pending_offers_count: 0,
        expired_offers_count: 0,
        no_rider_events_count: 0,
        nowMs: now,
      }).delay_reason,
    ).toBe('KITCHEN_DELAY');

    expect(
      classifyOrderDelay({
        status: 'READY',
        payment_status: 'SUCCEEDED',
        rider_id: null,
        rider_online: null,
        created_at: isoAgo(300),
        updated_at: isoAgo(90),
        ready_at: isoAgo(90),
        assigned_at: null,
        picked_up_at: null,
        pending_offers_count: 1,
        expired_offers_count: 2,
        no_rider_events_count: 0,
        nowMs: now,
      }).delay_reason,
    ).toBe('DISPATCH_TIMEOUT_CASCADE');

    expect(
      classifyOrderDelay({
        status: 'PICKED_UP',
        payment_status: 'SUCCEEDED',
        rider_id: 'r-1',
        rider_online: false,
        created_at: isoAgo(900),
        updated_at: isoAgo(200),
        ready_at: isoAgo(400),
        assigned_at: isoAgo(350),
        picked_up_at: isoAgo(200),
        pending_offers_count: 0,
        expired_offers_count: 0,
        no_rider_events_count: 0,
        nowMs: now,
      }).delay_reason,
    ).toBe('RIDER_OFFLINE_OR_STALE');
  });
});

describe('POST /api/support/ask & Grounded Tool Calling (M7)', () => {
  const orderId = '11111111-1111-4111-8111-111111111111';
  const customerId = '22222222-2222-4222-8222-222222222222';
  const restaurantId = '33333333-3333-4333-8333-333333333333';

  function createSupportMocks() {
    const orderRow = {
      id: orderId,
      customer_id: customerId,
      restaurant_id: restaurantId,
      rider_id: null,
      status: 'READY',
      payment_status: 'SUCCEEDED',
      total: 350,
      delivery_lat: 12.98,
      delivery_lng: 77.6,
      rest_lat: 12.97,
      rest_lng: 77.59,
      items: [],
      ready_at: new Date(Date.now() - 45_000),
      assigned_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      cancellation_reason: null,
      created_at: new Date(Date.now() - 300_000),
      updated_at: new Date(Date.now() - 45_000),
    };

    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM orders o')) {
          return { rows: [orderRow], rowCount: 1 };
        }
        if (sql.includes('FROM orders WHERE id = $1')) {
          return { rows: [orderRow], rowCount: 1 };
        }
        if (sql.includes('FROM dispatch_offers')) {
          return {
            rows: [
              {
                id: 'off-1',
                rider_id: 'r-1',
                status: 'EXPIRED',
                attempt_number: 1,
                expires_at: new Date(),
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM order_events')) {
          return {
            rows: [
              {
                event_type: 'DISPATCH_OFFER_EXPIRED',
                metadata: { offer_id: 'off-1' },
                created_at: new Date(),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as Pool;

    const redis = {
      ping: vi.fn().mockResolvedValue('PONG'),
      zscore: vi.fn().mockResolvedValue(null),
      hgetall: vi.fn().mockResolvedValue({}),
    } as unknown as Redis;

    return { pool, redis };
  }

  it('executes real tools via LLM runner and returns grounded answer', async () => {
    const { pool, redis } = createSupportMocks();
    const llmRunner: LlmRunner = {
      generateGroundedAnswer: vi.fn(async ({ executeTool }) => {
        const statusData = (await executeTool('get_order_status', { order_id: orderId })) as {
          status: string;
        };
        const delayData = (await executeTool('classify_delay_reason', {
          order_id: orderId,
        })) as { delay_reason: string };
        return `Your order is ${statusData.status} (${delayData.delay_reason}).`;
      }),
    };

    const app = await buildApp({ env: testEnv, pool, redis, llmRunner });
    const token = signActorToken({ id: customerId, role: 'customer' }, testEnv);

    const res = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${token}` },
      payload: { order_id: orderId, question: 'Why is my order late?' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      answer: 'Your order is READY (DISPATCH_TIMEOUT_CASCADE).',
      order_id: orderId,
      status: 'READY',
      delay_reason: 'DISPATCH_TIMEOUT_CASCADE',
      grounded: true,
      provider: 'gemini',
    });
    expect(res.json().tool_calls).toContain('get_order_status');
    expect(res.json().tool_calls).toContain('classify_delay_reason');

    await app.close();
  });

  it('falls back to deterministic tool-grounded response if LLM is unavailable', async () => {
    const { pool, redis } = createSupportMocks();
    const app = await buildApp({ env: testEnv, pool, redis, llmRunner: null });
    const token = signActorToken({ id: customerId, role: 'customer' }, testEnv);

    const res = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${token}` },
      payload: { order_id: orderId, question: 'Where is my order?' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      order_id: orderId,
      status: 'READY',
      delay_reason: 'DISPATCH_TIMEOUT_CASCADE',
      grounded: true,
      provider: 'grounded-fallback',
    });
    expect(res.json().answer).toContain('READY');

    await app.close();
  });

  it('falls back cleanly if Gemini contradicts authoritative order status or times out', async () => {
    const { pool, redis } = createSupportMocks();
    const lyingRunner: LlmRunner = {
      generateGroundedAnswer: vi.fn(async ({ executeTool }) => {
        await executeTool('get_order_status', { order_id: orderId });
        return 'Your order status is DELIVERED!';
      }),
    };
    const app = await buildApp({ env: testEnv, pool, redis, llmRunner: lyingRunner });
    const token = signActorToken({ id: customerId, role: 'customer' }, testEnv);

    const res = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${token}` },
      payload: { order_id: orderId, question: 'Where is my order?' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'READY',
      provider: 'grounded-fallback',
      grounded: true,
    });
    expect(res.json().answer).toContain('READY');

    await app.close();
  });

  it('rejects an LLM answer that made zero tool calls and uses deterministic grounded fallback', async () => {
    const { pool, redis } = createSupportMocks();
    const zeroToolRunner: LlmRunner = {
      generateGroundedAnswer: vi.fn().mockResolvedValue('Your order is READY and arriving soon.'),
    };
    const app = await buildApp({ env: testEnv, pool, redis, llmRunner: zeroToolRunner });
    const token = signActorToken({ id: customerId, role: 'customer' }, testEnv);

    const res = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${token}` },
      payload: { order_id: orderId, question: 'Where is my order?' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'READY',
      provider: 'grounded-fallback',
      grounded: true,
    });

    await app.close();
  });

  it('blocks non-admin access to GET /api/support/ops/delays', async () => {
    const { pool, redis } = createSupportMocks();
    const app = await buildApp({ env: testEnv, pool, redis, llmRunner: null });
    const customerToken = signActorToken({ id: customerId, role: 'customer' }, testEnv);

    const res = await app.inject({
      method: 'GET',
      url: '/api/support/ops/delays',
      headers: { authorization: `Bearer ${customerToken}` },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    await app.close();
  });
});
