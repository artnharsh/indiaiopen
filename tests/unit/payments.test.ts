import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv } from '../../src/config/env.js';
import { buildApp } from '../../src/shared/http/app.js';
import {
  computeWebhookSignature,
  verifyWebhookSignature,
} from '../../src/modules/payments/payments.signature.js';
import type { OrderRecord } from '../../src/modules/orders/orders.state-machine.js';

const testEnv = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'test-jwt-secret-at-least-16-chars',
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: '300',
});

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    customer_id: '22222222-2222-4222-8222-222222222222',
    restaurant_id: '33333333-3333-4333-8333-333333333333',
    rider_id: null,
    status: 'PLACED',
    payment_status: 'PENDING',
    total: 420,
    delivery_lat: 12.9716,
    delivery_lng: 77.5946,
    items: [],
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

describe('Webhook HMAC-SHA256 Signature Verification', () => {
  it('accepts valid X-Signature and rejects tampered body, wrong secret, and expired timestamps', () => {
    const rawBody =
      '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"11111111-1111-4111-8111-111111111111","amount":420}}';
    const now = 1700000000;
    const sig = computeWebhookSignature('whsec_aiopen_r2_test', now, rawBody);
    const header = `t=${now},v1=${sig}`;

    expect(
      verifyWebhookSignature({
        headerValue: header,
        rawBody,
        secret: 'whsec_aiopen_r2_test',
        toleranceSeconds: 300,
        nowSeconds: now + 10,
      }),
    ).toBe(now);

    expect(() =>
      verifyWebhookSignature({
        headerValue: header,
        rawBody: rawBody + ' ',
        secret: 'whsec_aiopen_r2_test',
        toleranceSeconds: 300,
        nowSeconds: now,
      }),
    ).toThrowError(/verification failed/);

    expect(() =>
      verifyWebhookSignature({
        headerValue: header,
        rawBody,
        secret: 'wrong_secret',
        toleranceSeconds: 300,
        nowSeconds: now,
      }),
    ).toThrowError(/verification failed/);

    expect(() =>
      verifyWebhookSignature({
        headerValue: header,
        rawBody,
        secret: 'whsec_aiopen_r2_test',
        toleranceSeconds: 300,
        nowSeconds: now + 301,
      }),
    ).toThrowError(/tolerance window/);
  });
});

describe('POST /api/payments/webhook', () => {
  it('verifies signature over raw body, transitions PLACED -> ACCEPTED, and handles duplicate replays idempotently', async () => {
    let order = makeOrder();
    const seenEvents = new Set<string>();

    const pool = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (!sql.includes('INSERT INTO payment_events')) {
          return { rows: [], rowCount: 0 };
        }
        const type = String(params?.[1]);
        const amount = Number(params?.[2]);
        const eventId = String(params?.[3]);

        if (type === 'payment.succeeded' && Math.abs(amount - order.total) > 0.01) {
          return {
            rows: [{ before_row: order, after_row: null, inserted_event: false }],
            rowCount: 1,
          };
        }
        if (seenEvents.has(eventId)) {
          return {
            rows: [{ before_row: order, after_row: null, inserted_event: false }],
            rowCount: 1,
          };
        }
        seenEvents.add(eventId);
        const before = { ...order };
        if (type === 'payment.succeeded') {
          order = {
            ...order,
            payment_status: 'SUCCEEDED',
            status: order.status === 'PLACED' ? 'ACCEPTED' : order.status,
          };
          return {
            rows: [{ before_row: before, after_row: order, inserted_event: true }],
            rowCount: 1,
          };
        }
        return {
          rows: [{ before_row: before, after_row: null, inserted_event: true }],
          rowCount: 1,
        };
      }),
      connect: vi.fn(),
    } as unknown as Pool;
    const redis = { ping: vi.fn() } as unknown as Redis;
    const app = await buildApp({ env: testEnv, pool, redis });

    const rawBody = JSON.stringify(
      {
        id: 'evt_test_1',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 420 },
      },
      null,
      2,
    );
    const ts = Math.floor(Date.now() / 1000);
    const v1 = computeWebhookSignature('whsec_aiopen_r2_test', ts, rawBody);

    const forged = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${ts},v1=${'0'.repeat(64)}`,
      },
      payload: rawBody,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe('INVALID_WEBHOOK_SIGNATURE');

    const underpaid = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${ts},v1=${computeWebhookSignature(
          'whsec_aiopen_r2_test',
          ts,
          JSON.stringify({
            id: 'evt_underpaid_1',
            type: 'payment.succeeded',
            data: { order_id: order.id, amount: 1 },
          }),
        )}`,
      },
      payload: JSON.stringify({
        id: 'evt_underpaid_1',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 1 },
      }),
    });
    expect(underpaid.statusCode).toBe(400);
    expect(underpaid.json().error.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    const valid = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${ts},v1=${v1}`,
      },
      payload: rawBody,
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toMatchObject({
      received: true,
      duplicate: false,
      order_status: 'ACCEPTED',
      payment_status: 'SUCCEEDED',
    });

    // Advance order to READY before replaying same webhook event ID
    order = { ...order, status: 'READY' };
    const replay = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${ts},v1=${v1}`,
      },
      payload: rawBody,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({
      received: true,
      duplicate: true,
      order_status: 'READY',
    });

    await app.close();
  });
});
