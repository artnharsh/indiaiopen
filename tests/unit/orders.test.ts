import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { signActorToken } from '../../src/shared/auth/jwt.js';
import { buildApp } from '../../src/shared/http/app.js';
import {
  validateStatusTransition,
  type OrderRecord,
} from '../../src/modules/orders/orders.state-machine.js';
import { AppError } from '../../src/shared/errors/app-error.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
  ENABLE_EVAL_HOOKS: 'true',
});

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    customer_id: '22222222-2222-4222-8222-222222222222',
    restaurant_id: '33333333-3333-4333-8333-333333333333',
    rider_id: null,
    status: 'PLACED',
    payment_status: 'PENDING',
    total: 350,
    delivery_lat: 12.9716,
    delivery_lng: 77.5946,
    items: [{ name: 'Biryani', quantity: 1, price: 350 }],
    ready_at: null,
    assigned_at: null,
    picked_up_at: null,
    delivered_at: null,
    cancelled_at: null,
    cancellation_reason: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('Order State Machine', () => {
  it('blocks PLACED -> ACCEPTED before payment succeeds', () => {
    const order = makeOrder({ status: 'PLACED', payment_status: 'PENDING' });
    expect(() =>
      validateStatusTransition(order, 'ACCEPTED', {
        id: order.restaurant_id,
        role: 'restaurant',
      }),
    ).toThrowError(AppError);
  });

  it('allows PLACED -> ACCEPTED after payment succeeds', () => {
    const order = makeOrder({ status: 'PLACED', payment_status: 'SUCCEEDED' });
    expect(() =>
      validateStatusTransition(order, 'ACCEPTED', {
        id: order.restaurant_id,
        role: 'restaurant',
      }),
    ).not.toThrow();
  });

  it('allows idempotent ACCEPTED -> ACCEPTED for restaurant after payment succeeds', () => {
    const order = makeOrder({ status: 'ACCEPTED', payment_status: 'SUCCEEDED' });
    expect(
      validateStatusTransition(order, 'ACCEPTED', {
        id: order.restaurant_id,
        role: 'restaurant',
      }),
    ).toBe('NOOP_IDEMPOTENT');
  });

  it('rejects illegal transition PLACED -> READY and terminal DELIVERED -> CANCELLED', () => {
    const placed = makeOrder({ status: 'PLACED', payment_status: 'SUCCEEDED' });
    expect(() =>
      validateStatusTransition(placed, 'READY', {
        id: placed.restaurant_id,
        role: 'restaurant',
      }),
    ).toThrowError(/Cannot transition/);

    const delivered = makeOrder({ status: 'DELIVERED', payment_status: 'SUCCEEDED' });
    expect(() =>
      validateStatusTransition(delivered, 'CANCELLED', {
        id: delivered.customer_id,
        role: 'customer',
      }),
    ).toThrowError(/Cannot transition/);
  });

  it('blocks READY -> PICKED_UP if no rider is assigned', () => {
    const order = makeOrder({ status: 'READY', payment_status: 'SUCCEEDED', rider_id: null });
    expect(() =>
      validateStatusTransition(order, 'PICKED_UP', {
        id: '44444444-4444-4444-8444-444444444444',
        role: 'admin',
      }),
    ).toThrowError(/rider is assigned/);
  });
});

describe('Orders HTTP Endpoints & Idempotency', () => {
  it('rejects POST /api/orders without Idempotency-Key header', async () => {
    const pool = { query: vi.fn(), connect: vi.fn() } as unknown as Pool;
    const redis = { ping: vi.fn() } as unknown as Redis;
    const app = await buildApp({ env: testEnv, pool, redis });

    const customerToken = signActorToken(
      { id: '22222222-2222-4222-8222-222222222222', role: 'customer' },
      testEnv,
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {
        restaurant_id: '33333333-3333-4333-8333-333333333333',
        total: 350,
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MISSING_IDEMPOTENCY_KEY');
    await app.close();
  });

  it('enforces idempotency replay and conflict detection on POST /api/orders', async () => {
    const storedOrder = makeOrder();
    const idempotencyStore = new Map<
      string,
      { request_hash: string; response_status: number; response_body: OrderRecord }
    >();

    const pool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('fast_create_order_idempotent')) {
          const actorId = String(params?.[0]);
          const key = String(params?.[1]);
          const hash = String(params?.[2]);
          const entry = idempotencyStore.get(`${actorId}:${key}`);
          if (entry) {
            if (entry.request_hash !== hash) {
              return {
                rows: [{ outcome: 'CONFLICT', response_status: 409, order_json: null }],
                rowCount: 1,
              };
            }
            return {
              rows: [
                {
                  outcome: 'REPLAYED',
                  response_status: entry.response_status,
                  order_json: entry.response_body,
                },
              ],
              rowCount: 1,
            };
          }
          idempotencyStore.set(`${actorId}:${key}`, {
            request_hash: hash,
            response_status: 201,
            response_body: storedOrder,
          });
          return {
            rows: [{ outcome: 'CREATED', response_status: 201, order_json: storedOrder }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
      connect: vi.fn(),
    } as unknown as Pool;
    const redis = { ping: vi.fn() } as unknown as Redis;
    const app = await buildApp({ env: testEnv, pool, redis });

    const customerToken = signActorToken(
      { id: storedOrder.customer_id, role: 'customer' },
      testEnv,
    );

    const payload = {
      restaurant_id: storedOrder.restaurant_id,
      total: 350,
    };

    const first = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'order-key-1',
      },
      payload,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().id).toBe(storedOrder.id);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'order-key-1',
      },
      payload,
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json().id).toBe(storedOrder.id);

    const conflict = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': 'order-key-1',
      },
      payload: { ...payload, total: 999 },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');

    await app.close();
  });

  it('prevents unrelated customers from reading another customer order', async () => {
    const storedOrder = makeOrder();
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [storedOrder], rowCount: 1 }),
      connect: vi.fn(),
    } as unknown as Pool;
    const redis = { ping: vi.fn() } as unknown as Redis;
    const app = await buildApp({ env: testEnv, pool, redis });

    const otherToken = signActorToken(
      { id: '99999999-9999-4999-8999-999999999999', role: 'customer' },
      testEnv,
    );

    const res = await app.inject({
      method: 'GET',
      url: `/api/orders/${storedOrder.id}`,
      headers: { authorization: `Bearer ${otherToken}` },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    await app.close();
  });

  it('transitions ACCEPTED -> READY via single CTE forwarding restaurant coords and handles idempotent ACCEPTED noop', async () => {
    const readyOrder = makeOrder({
      status: 'READY',
      payment_status: 'SUCCEEDED',
      ready_at: new Date().toISOString(),
    });
    const acceptedOrder = makeOrder({ status: 'ACCEPTED', payment_status: 'SUCCEEDED' });
    const onOrderReady = vi.fn().mockResolvedValue(undefined);

    const pool = {
      query: vi.fn(async (_sql: string, params?: unknown[]) => {
        if (params?.[1] === 'READY') {
          return {
            rows: [
              {
                before_row: acceptedOrder,
                after_row: readyOrder,
                rest_coords: { lat: 12.9716, lng: 77.5946 },
                cancelled_offers: [],
              },
            ],
            rowCount: 1,
          };
        }
        return {
          rows: [
            {
              before_row: acceptedOrder,
              after_row: null,
              rest_coords: null,
              cancelled_offers: [],
            },
          ],
          rowCount: 1,
        };
      }),
      connect: vi.fn(),
    } as unknown as Pool;
    const redis = { ping: vi.fn() } as unknown as Redis;
    const app = await buildApp({ env: testEnv, pool, redis, orderHooks: { onOrderReady } });

    const restToken = signActorToken(
      { id: acceptedOrder.restaurant_id, role: 'restaurant' },
      testEnv,
    );

    const idempRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${acceptedOrder.id}/status`,
      headers: { authorization: `Bearer ${restToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(idempRes.statusCode).toBe(200);
    expect(idempRes.json().status).toBe('ACCEPTED');

    const readyRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${readyOrder.id}/status`,
      headers: { authorization: `Bearer ${restToken}` },
      payload: { status: 'READY' },
    });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json().status).toBe('READY');
    expect(onOrderReady).toHaveBeenCalledWith(readyOrder.id, { lat: 12.9716, lng: 77.5946 });

    await app.close();
  });
});
