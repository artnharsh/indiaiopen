import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Queue } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { loadEnv, type Env } from '../../src/config/env.js';
import { createDbPool } from '../../src/shared/db/pool.js';
import { createRedisClient } from '../../src/shared/redis/client.js';
import { buildApp } from '../../src/shared/http/app.js';
import { computeWebhookSignature } from '../../src/modules/payments/payments.signature.js';
import {
  createDispatchQueue,
  DISPATCH_QUEUE_NAME,
  parseRedisConnection,
  type DispatchJobData,
  type DispatchProducer,
} from '../../src/modules/dispatch/dispatch.queue.js';
import {
  releaseOfflinePrePickupOrders,
  sweepUnassignedReadyOrders,
} from '../../src/modules/dispatch/dispatch.service.js';
import {
  startDispatchWorker,
  type DispatchWorkerRuntime,
} from '../../src/modules/dispatch/dispatch.worker.js';
import { RIDERS_GEO_KEY, RIDERS_LAST_SEEN_KEY } from '../../src/modules/riders/riders.location.js';

describe('G1 Integration Tests: Dispatch Races, Timeouts, Webhooks & Idempotency', () => {
  let env: Env;
  let pool: Pool;
  let redis: Redis;
  let producer: DispatchProducer;
  let cleanupQueue: Queue<DispatchJobData>;
  let workerRuntime: DispatchWorkerRuntime;
  let app: FastifyInstance;

  beforeAll(async () => {
    env = loadEnv({
      ...process.env,
      NODE_ENV: 'test',
      ENABLE_EVAL_HOOKS: 'true',
      RATE_LIMIT_ENABLED: 'false',
      PAYMENT_WEBHOOK_SECRET: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
      OFFER_TIMEOUT_SECONDS: '1',
      RIDER_OFFLINE_SECONDS: '60',
    });

    pool = createDbPool(env.DATABASE_URL);
    redis = createRedisClient(env.REDIS_URL);
    producer = createDispatchQueue(env.REDIS_URL);
    cleanupQueue = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: parseRedisConnection(env.REDIS_URL),
    });
    workerRuntime = startDispatchWorker({ env, pool, redis, producer });
    app = await buildApp({
      env,
      pool,
      redis,
      orderHooks: {
        onOrderReady: async (orderId) => {
          await producer.enqueueDispatchOrder(orderId);
        },
      },
    });
  });

  async function cleanupAllState() {
    await pool.query('TRUNCATE users CASCADE');
    await cleanupQueue.drain(true);
    const [posKeys, idleKeys, activeKeys, cacheVerKeys, offerKeys, syncedKeys] = await Promise.all([
      redis.keys('rider:pos:*'),
      redis.keys('rider:idle:*'),
      redis.keys('rider:active_orders:*'),
      redis.keys('rider:cache_ver:*'),
      redis.keys('rider:offers:*'),
      redis.keys('rider:offers_synced:*'),
    ]);
    const keysToDelete = [
      RIDERS_GEO_KEY,
      RIDERS_LAST_SEEN_KEY,
      ...posKeys,
      ...idleKeys,
      ...activeKeys,
      ...cacheVerKeys,
      ...offerKeys,
      ...syncedKeys,
    ];
    if (keysToDelete.length > 0) {
      await redis.del(...keysToDelete);
    }
  }

  beforeEach(async () => {
    await cleanupAllState();
  });

  afterAll(async () => {
    await cleanupAllState();
    await app.close();
    await workerRuntime.close();
    await cleanupQueue.close();
    await producer.close();
    await redis.quit();
    await pool.end();
  });

  async function seedActors(riders: number, restaurants: number, customers: number, capacity = 2) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders,
        restaurants,
        customers,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: capacity,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  async function payOrder(orderId: string, amount: number, eventId: string) {
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, ts, rawBody);
    return app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${ts},v1=${sig}`,
      },
      payload: rawBody,
    });
  }

  async function waitForOffers(riderId: string, token: string, minCount = 1) {
    for (let i = 0; i < 60; i++) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/riders/${riderId}/offers`,
        headers: { authorization: `Bearer ${token}` },
      });
      const offers = res.json().offers as Array<{ offer_id: string; order_id: string }>;
      if (offers.length >= minCount) return offers;
      await new Promise((r) => setTimeout(r, 100));
    }
    return [];
  }

  it('handles 10 concurrent identical POST /api/orders with same Idempotency-Key without duplicates', async () => {
    const { restaurants, customers } = await seedActors(0, 1, 1);
    const rest = restaurants[0]!;
    const cust = customers[0]!;

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': 'race-order-key-1',
          },
          payload: { restaurant_id: rest.id, total: 299 },
        }),
      ),
    );

    const ids = new Set(responses.map((r) => r.json().id as string));
    expect(ids.size).toBe(1);
    for (const r of responses) {
      expect(r.statusCode).toBe(201);
    }

    const dbCount = await pool.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM orders');
    expect(Number(dbCount.rows[0]?.cnt)).toBe(1);
  });

  it('prevents double assignment when 10 concurrent accept requests race on the same offer', async () => {
    const { riders, restaurants, customers } = await seedActors(1, 1, 1, 2);
    const rider = riders[0]!;
    const rest = restaurants[0]!;
    const cust = customers[0]!;

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    const order = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${cust.token}`,
          'idempotency-key': 'race-accept-1',
        },
        payload: { restaurant_id: rest.id, total: 400 },
      })
    ).json();

    expect((await payOrder(order.id, 400, 'evt_race_1')).statusCode).toBe(200);
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const offers = await waitForOffers(rider.id, rider.token);
    expect(offers.length).toBe(1);
    const offer = offers[0]!;

    const acceptResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
      ),
    );

    const successes = acceptResponses.filter((r) => r.statusCode === 200);
    const conflicts = acceptResponses.filter((r) => r.statusCode === 409);

    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(9);

    const riderRow = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(riderRow.rows[0]?.active_orders).toBe(1);
  });

  it('automatically cascades timed-out offer to next rider via BullMQ and rejects late accept', async () => {
    const { riders, restaurants, customers } = await seedActors(2, 1, 1, 1);
    const [r1, r2] = riders;
    const rest = restaurants[0]!;
    const cust = customers[0]!;

    // R1 closer than R2
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r1!.id}/location`,
      headers: { authorization: `Bearer ${r1!.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${r2!.id}/location`,
      headers: { authorization: `Bearer ${r2!.token}` },
      payload: { lat: 12.976, lng: 77.599 },
    });

    const order = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${cust.token}`,
          'idempotency-key': 'cascade-order-1',
        },
        payload: { restaurant_id: rest.id, total: 350 },
      })
    ).json();

    await payOrder(order.id, 350, 'evt_cascade_1');
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const offers1 = await waitForOffers(r1!.id, r1!.token);
    expect(offers1.length).toBe(1);

    // Wait for real 1s BullMQ offer-timeout job to expire R1's offer and cascade to R2
    const offers2 = await waitForOffers(r2!.id, r2!.token);
    expect(offers2.length).toBe(1);

    const lateAccept = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1!.id}/offers/${offers1[0]!.offer_id}/accept`,
      headers: { authorization: `Bearer ${r1!.token}` },
    });
    expect(lateAccept.statusCode).toBe(409);
    expect(lateAccept.json().error.code).toBe('OFFER_EXPIRED');

    // Also verify direct late-accept on an expired PENDING row persists EXPIRED in DB
    const expiredOfferRes = await pool.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt_number, expires_at)
       VALUES ($1, $2, 'PENDING', 99, NOW() - INTERVAL '5 seconds')
       RETURNING id`,
      [order.id, r1!.id],
    );
    const expiredId = expiredOfferRes.rows[0]!.id;
    const directLate = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1!.id}/offers/${expiredId}/accept`,
      headers: { authorization: `Bearer ${r1!.token}` },
    });
    expect(directLate.statusCode).toBe(409);
    expect(directLate.json().error.code).toBe('OFFER_EXPIRED');
    const persisted = await pool.query<{ status: string }>(
      'SELECT status FROM dispatch_offers WHERE id = $1',
      [expiredId],
    );
    expect(persisted.rows[0]?.status).toBe('EXPIRED');

    const r2Accept = await app.inject({
      method: 'POST',
      url: `/api/riders/${r2!.id}/offers/${offers2[0]!.offer_id}/accept`,
      headers: { authorization: `Bearer ${r2!.token}` },
    });
    expect(r2Accept.statusCode).toBe(200);
    expect(r2Accept.json().order.rider_id).toBe(r2!.id);
  });

  it('excludes riders silent >= 60s from dispatch', async () => {
    const { riders, restaurants, customers } = await seedActors(2, 1, 1, 1);
    const [staleRider, activeRider] = riders;
    const rest = restaurants[0]!;
    const cust = customers[0]!;

    // Stale rider is right next to restaurant, but last ping was 65s ago
    await app.inject({
      method: 'POST',
      url: `/api/riders/${staleRider!.id}/location`,
      headers: { authorization: `Bearer ${staleRider!.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });
    await redis.zadd(RIDERS_LAST_SEEN_KEY, Date.now() - 65_000, staleRider!.id);

    await app.inject({
      method: 'POST',
      url: `/api/riders/${activeRider!.id}/location`,
      headers: { authorization: `Bearer ${activeRider!.token}` },
      payload: { lat: 12.975, lng: 77.598 },
    });

    const order = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${cust.token}`,
          'idempotency-key': 'offline-order-1',
        },
        payload: { restaurant_id: rest.id, total: 220 },
      })
    ).json();

    await payOrder(order.id, 220, 'evt_offline_1');
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const activeOffers = await waitForOffers(activeRider!.id, activeRider!.token);
    expect(activeOffers).toHaveLength(1);
    expect(activeOffers[0]!.order_id).toBe(order.id);

    const staleOffers = await app.inject({
      method: 'GET',
      url: `/api/riders/${staleRider!.id}/offers`,
      headers: { authorization: `Bearer ${staleRider!.token}` },
    });
    expect(staleOffers.json().offers).toHaveLength(0);
  });

  it('handles 15 parallel READY orders across 10 riders (cap=2) with zero double assignment or over-capacity', async () => {
    const { riders, restaurants, customers } = await seedActors(10, 2, 15, 2);

    await Promise.all(
      riders.map((r, i) =>
        app.inject({
          method: 'POST',
          url: `/api/riders/${r.id}/location`,
          headers: { authorization: `Bearer ${r.token}` },
          payload: {
            lat: 12.9716 + (i % 5) * 0.0005,
            lng: 77.5946 + Math.floor(i / 5) * 0.0005,
          },
        }),
      ),
    );

    const orderIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      const rest = restaurants[i % restaurants.length]!;
      const cust = customers[i]!;
      const ord = (
        await app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': `burst-ord-${i}`,
          },
          payload: { restaurant_id: rest.id, total: 150 + i },
        })
      ).json();
      await payOrder(ord.id, 150 + i, `evt_burst_${i}`);
      orderIds.push(ord.id);
    }

    // Trigger all 15 READY transitions concurrently
    await Promise.all(
      orderIds.map((id, i) =>
        app.inject({
          method: 'POST',
          url: `/api/orders/${id}/status`,
          headers: { authorization: `Bearer ${restaurants[i % restaurants.length]!.token}` },
          payload: { status: 'READY' },
        }),
      ),
    );

    // Poll riders and accept offers until all 15 orders are assigned
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const assignedRes = await pool.query<{ cnt: string }>(
        'SELECT COUNT(*) AS cnt FROM orders WHERE rider_id IS NOT NULL',
      );
      if (Number(assignedRes.rows[0]?.cnt) === 15) break;

      await Promise.all(
        riders.map(async (r) => {
          const offersRes = await app.inject({
            method: 'GET',
            url: `/api/riders/${r.id}/offers`,
            headers: { authorization: `Bearer ${r.token}` },
          });
          const offers = offersRes.json().offers as Array<{ offer_id: string }>;
          for (const o of offers) {
            await app.inject({
              method: 'POST',
              url: `/api/riders/${r.id}/offers/${o.offer_id}/accept`,
              headers: { authorization: `Bearer ${r.token}` },
            });
          }
        }),
      );
      await new Promise((r) => setTimeout(r, 100));
    }

    const [ordersCheck, offersDupCheck, capCheck] = await Promise.all([
      pool.query<{ assigned: string }>(
        'SELECT COUNT(*) AS assigned FROM orders WHERE rider_id IS NOT NULL',
      ),
      pool.query<{ order_id: string }>(
        `SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1`,
      ),
      pool.query<{ id: string }>(
        `SELECT id FROM riders WHERE active_orders > capacity OR active_orders < 0`,
      ),
    ]);

    expect(Number(ordersCheck.rows[0]?.assigned)).toBe(15);
    expect(offersDupCheck.rows).toHaveLength(0);
    expect(capCheck.rows).toHaveLength(0);
  }, 25000);

  it('rejects payment underpayment, allows idempotent restaurant ACCEPTED, and dispatches across 60 riders (no 50-rider cutoff)', async () => {
    const { riders, restaurants, customers } = await seedActors(60, 2, 60, 1);

    await Promise.all(
      riders.map((r, i) =>
        app.inject({
          method: 'POST',
          url: `/api/riders/${r.id}/location`,
          headers: { authorization: `Bearer ${r.token}` },
          payload: {
            lat: 12.9716 + (i % 10) * 0.0005,
            lng: 77.5946 + Math.floor(i / 10) * 0.0005,
          },
        }),
      ),
    );

    const orderIds: string[] = [];
    for (let i = 0; i < 60; i++) {
      const rest = restaurants[i % restaurants.length]!;
      const cust = customers[i]!;
      const ord = (
        await app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': `cap60-ord-${i}`,
          },
          payload: { restaurant_id: rest.id, total: 500 },
        })
      ).json();

      if (i === 0) {
        const underpay = await payOrder(ord.id, 1, 'evt_underpay_60');
        expect(underpay.statusCode).toBe(400);
        expect(underpay.json().error.code).toBe('PAYMENT_AMOUNT_MISMATCH');
      }

      const paid = await payOrder(ord.id, 500, `evt_cap60_${i}`);
      expect(paid.statusCode).toBe(200);

      if (i === 0) {
        const restAccept = await app.inject({
          method: 'POST',
          url: `/api/orders/${ord.id}/status`,
          headers: { authorization: `Bearer ${rest.token}` },
          payload: { status: 'ACCEPTED' },
        });
        expect(restAccept.statusCode).toBe(200);
        expect(restAccept.json().status).toBe('ACCEPTED');
      }

      orderIds.push(ord.id);
    }

    await Promise.all(
      orderIds.map((id, i) =>
        app.inject({
          method: 'POST',
          url: `/api/orders/${id}/status`,
          headers: { authorization: `Bearer ${restaurants[i % restaurants.length]!.token}` },
          payload: { status: 'READY' },
        }),
      ),
    );

    const deadline = Date.now() + 18_000;
    while (Date.now() < deadline) {
      const assignedRes = await pool.query<{ cnt: string }>(
        'SELECT COUNT(*) AS cnt FROM orders WHERE rider_id IS NOT NULL',
      );
      if (Number(assignedRes.rows[0]?.cnt) === 60) break;

      await Promise.all(
        riders.map(async (r) => {
          const offersRes = await app.inject({
            method: 'GET',
            url: `/api/riders/${r.id}/offers`,
            headers: { authorization: `Bearer ${r.token}` },
          });
          const offers = offersRes.json().offers as Array<{ offer_id: string }>;
          for (const o of offers) {
            await app.inject({
              method: 'POST',
              url: `/api/riders/${r.id}/offers/${o.offer_id}/accept`,
              headers: { authorization: `Bearer ${r.token}` },
            });
          }
        }),
      );
      await new Promise((r) => setTimeout(r, 100));
    }

    const assignedFinal = await pool.query<{ cnt: string }>(
      'SELECT COUNT(*) AS cnt FROM orders WHERE rider_id IS NOT NULL',
    );
    expect(Number(assignedFinal.rows[0]?.cnt)).toBe(60);
  }, 30000);

  it('recovers a READY order when a rider comes online 6s later via sweeper', async () => {
    const { riders, restaurants, customers } = await seedActors(1, 1, 1, 1);
    const rider = riders[0]!;
    const rest = restaurants[0]!;
    const cust = customers[0]!;

    const ord = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'late-rider-1' },
        payload: { restaurant_id: rest.id, total: 250 },
      })
    ).json();
    await payOrder(ord.id, 250, 'evt_late_rider_1');
    await app.inject({
      method: 'POST',
      url: `/api/orders/${ord.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    // Rider comes online after initial dispatch attempts see zero online riders
    await new Promise((r) => setTimeout(r, 1500));
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    const offers = await waitForOffers(rider.id, rider.token);
    expect(offers).toHaveLength(1);
    expect(offers[0]!.order_id).toBe(ord.id);
  }, 15000);

  it('prevents retry pile-up and logs at most one NO_RIDER event per waiting READY order across sweeps', async () => {
    const { restaurants, customers } = await seedActors(0, 1, 5, 1);
    const rest = restaurants[0]!;

    for (let i = 0; i < 5; i++) {
      const cust = customers[i]!;
      const ord = (
        await app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `backlog-ord-${i}` },
          payload: { restaurant_id: rest.id, total: 200 },
        })
      ).json();
      await payOrder(ord.id, 200, `evt_backlog_${i}`);
      await app.inject({
        method: 'POST',
        url: `/api/orders/${ord.id}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'READY' },
      });
    }

    for (let i = 0; i < 3; i++) {
      await sweepUnassignedReadyOrders(pool, producer, redis);
      await new Promise((r) => setTimeout(r, 150));
    }

    const noRiderEvts = await pool.query<{ order_id: string; cnt: string }>(
      `SELECT order_id, COUNT(*)::text AS cnt
       FROM order_events
       WHERE event_type = 'DISPATCH_NO_RIDER_AVAILABLE'
       GROUP BY order_id`,
    );
    expect(noRiderEvts.rows).toHaveLength(5);
    for (const row of noRiderEvts.rows) {
      expect(Number(row.cnt)).toBe(1);
    }

    const delayedCount = await redis.zcard(`bull:${DISPATCH_QUEUE_NAME}:delayed`);
    expect(delayedCount).toBe(0);
  }, 15000);

  it('maintains strict consistency under concurrent accept vs cancel races', async () => {
    const { riders, restaurants, customers } = await seedActors(2, 1, 1, 2);
    const rider = riders[0]!;
    const rest = restaurants[0]!;
    const cust = customers[0]!;

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    for (let i = 0; i < 40; i++) {
      const ord = (
        await app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': `accept-cancel-${i}`,
          },
          payload: { restaurant_id: rest.id, total: 300 },
        })
      ).json();
      await payOrder(ord.id, 300, `evt_acc_can_${i}`);
      await app.inject({
        method: 'POST',
        url: `/api/orders/${ord.id}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'READY' },
      });

      const offers = await waitForOffers(rider.id, rider.token);
      const offer = offers.find((o) => o.order_id === ord.id) ?? offers[0]!;

      const [acceptRes, cancelRes] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        }),
        app.inject({
          method: 'POST',
          url: `/api/orders/${ord.id}/status`,
          headers: { authorization: `Bearer ${rest.token}` },
          payload: { status: 'CANCELLED', reason: 'out_of_stock' },
        }),
      ]);

      expect([200, 409]).toContain(acceptRes.statusCode);
      expect([200, 409]).toContain(cancelRes.statusCode);
      expect(acceptRes.statusCode === 200 || cancelRes.statusCode === 200).toBe(true);

      if (acceptRes.statusCode === 200) {
        await app.inject({
          method: 'POST',
          url: `/api/orders/${ord.id}/status`,
          headers: { authorization: `Bearer ${rider.token}` },
          payload: { status: 'PICKED_UP' },
        });
        await app.inject({
          method: 'POST',
          url: `/api/orders/${ord.id}/status`,
          headers: { authorization: `Bearer ${rider.token}` },
          payload: { status: 'DELIVERED' },
        });
      }
    }

    const stats = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    const activeAssigned = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [rider.id],
    );
    expect(stats.rows[0]?.active_orders).toBe(Number(activeAssigned.rows[0]?.cnt));
  }, 30000);

  it('prioritizes same-restaurant batching when a rider already holds an active order at that restaurant', async () => {
    const { riders, restaurants, customers } = await seedActors(2, 1, 2, 2);
    const batchedRider = riders[0]!;
    const closerIdleRider = riders[1]!;
    const rest = restaurants[0]!;

    // batchedRider is slightly farther (~150m), closerIdleRider is ~30m away
    await app.inject({
      method: 'POST',
      url: `/api/riders/${batchedRider.id}/location`,
      headers: { authorization: `Bearer ${batchedRider.token}` },
      payload: { lat: 12.973, lng: 77.596 },
    });

    const ord1 = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${customers[0]!.token}`, 'idempotency-key': 'batch-1' },
        payload: { restaurant_id: rest.id, total: 350 },
      })
    ).json();
    await payOrder(ord1.id, 350, 'evt_batch_1');
    await app.inject({
      method: 'POST',
      url: `/api/orders/${ord1.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const offers1 = await waitForOffers(batchedRider.id, batchedRider.token);
    expect(offers1).toHaveLength(1);
    const accept1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${batchedRider.id}/offers/${offers1[0]!.offer_id}/accept`,
      headers: { authorization: `Bearer ${batchedRider.token}` },
    });
    expect(accept1.statusCode).toBe(200);

    // Bring closerIdleRider online very close to the restaurant, then mark ord2 READY at SAME restaurant
    await app.inject({
      method: 'POST',
      url: `/api/riders/${closerIdleRider.id}/location`,
      headers: { authorization: `Bearer ${closerIdleRider.token}` },
      payload: { lat: 12.9717, lng: 77.5947 },
    });

    const ord2 = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${customers[1]!.token}`, 'idempotency-key': 'batch-2' },
        payload: { restaurant_id: rest.id, total: 420 },
      })
    ).json();
    await payOrder(ord2.id, 420, 'evt_batch_2');
    await app.inject({
      method: 'POST',
      url: `/api/orders/${ord2.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const batchedOffers = await waitForOffers(batchedRider.id, batchedRider.token);
    expect(batchedOffers).toHaveLength(1);
    expect(batchedOffers[0]!.order_id).toBe(ord2.id);

    const evtRes = await pool.query<{ metadata: { batched?: boolean } }>(
      `SELECT metadata FROM order_events WHERE order_id = $1 AND event_type = 'DISPATCH_OFFERED'`,
      [ord2.id],
    );
    expect(evtRes.rows[0]?.metadata.batched).toBe(true);
  }, 15000);

  it('does not let same-restaurant batching skip the nearest free rider when the batched rider is > 1 km away', async () => {
    const { riders, restaurants, customers } = await seedActors(2, 1, 2, 2);
    const farBatchedRider = riders[0]!;
    const nearestFreeRider = riders[1]!;
    const rest = restaurants[0]!;

    // farBatchedRider starts near restaurant to accept ord1
    await app.inject({
      method: 'POST',
      url: `/api/riders/${farBatchedRider.id}/location`,
      headers: { authorization: `Bearer ${farBatchedRider.token}` },
      payload: { lat: 12.9718, lng: 77.5946 },
    });

    const ord1 = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${customers[0]!.token}`,
          'idempotency-key': 'far-batch-1',
        },
        payload: { restaurant_id: rest.id, total: 350 },
      })
    ).json();
    await payOrder(ord1.id, 350, 'evt_far_batch_1');
    await app.inject({
      method: 'POST',
      url: `/api/orders/${ord1.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const offers1 = await waitForOffers(farBatchedRider.id, farBatchedRider.token);
    expect(offers1).toHaveLength(1);
    const acc1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${farBatchedRider.id}/offers/${offers1[0]!.offer_id}/accept`,
      headers: { authorization: `Bearer ${farBatchedRider.token}` },
    });
    expect(acc1.statusCode).toBe(200);

    // Move farBatchedRider ~4.4 km away; place nearestFreeRider ~15 m from restaurant
    await app.inject({
      method: 'POST',
      url: `/api/riders/${farBatchedRider.id}/location`,
      headers: { authorization: `Bearer ${farBatchedRider.token}` },
      payload: { lat: 13.011, lng: 77.5946 },
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${nearestFreeRider.id}/location`,
      headers: { authorization: `Bearer ${nearestFreeRider.token}` },
      payload: { lat: 12.9717, lng: 77.5946 },
    });

    const ord2 = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: {
          authorization: `Bearer ${customers[1]!.token}`,
          'idempotency-key': 'far-batch-2',
        },
        payload: { restaurant_id: rest.id, total: 420 },
      })
    ).json();
    await payOrder(ord2.id, 420, 'evt_far_batch_2');
    await app.inject({
      method: 'POST',
      url: `/api/orders/${ord2.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const nearestOffers = await waitForOffers(nearestFreeRider.id, nearestFreeRider.token);
    expect(nearestOffers).toHaveLength(1);
    expect(nearestOffers[0]!.order_id).toBe(ord2.id);

    const farOffersRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${farBatchedRider.id}/offers`,
      headers: { authorization: `Bearer ${farBatchedRider.token}` },
    });
    expect(farOffersRes.json().offers).toHaveLength(0);
  }, 15000);

  it('releases pre-pickup READY order if assigned rider goes offline and re-dispatches to another rider', async () => {
    const { riders, restaurants, customers } = await seedActors(2, 1, 1, 1);
    const silentRider = riders[0]!;
    const backupRider = riders[1]!;
    const rest = restaurants[0]!;
    const cust = customers[0]!;

    await app.inject({
      method: 'POST',
      url: `/api/riders/${silentRider.id}/location`,
      headers: { authorization: `Bearer ${silentRider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    const ord = (
      await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'offline-rel-1' },
        payload: { restaurant_id: rest.id, total: 280 },
      })
    ).json();
    await payOrder(ord.id, 280, 'evt_offline_rel_1');
    await app.inject({
      method: 'POST',
      url: `/api/orders/${ord.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    const offers1 = await waitForOffers(silentRider.id, silentRider.token);
    expect(offers1).toHaveLength(1);
    await app.inject({
      method: 'POST',
      url: `/api/riders/${silentRider.id}/offers/${offers1[0]!.offer_id}/accept`,
      headers: { authorization: `Bearer ${silentRider.token}` },
    });

    // Simulate silentRider went silent >= 60s before PICKED_UP while backupRider comes online
    await pool.query(
      `UPDATE orders SET assigned_at = NOW() - INTERVAL '90 seconds' WHERE id = $1`,
      [ord.id],
    );
    await redis.zadd(RIDERS_LAST_SEEN_KEY, Date.now() - 90_000, silentRider.id);
    await app.inject({
      method: 'POST',
      url: `/api/riders/${backupRider.id}/location`,
      headers: { authorization: `Bearer ${backupRider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    const sub = redis.duplicate({ enableAutoPipelining: false, enableReadyCheck: false });
    const trackMessages: string[] = [];
    await sub.subscribe(`order:track:${ord.id}`);
    sub.on('message', (_chan, msg) => {
      trackMessages.push(msg);
    });

    const released = await releaseOfflinePrePickupOrders(pool, redis, producer, 60);
    expect(released).toBe(1);

    await new Promise((r) => setTimeout(r, 100));
    await sub.quit();
    const statusEvt = trackMessages
      .map((m) => JSON.parse(m) as { type: string; rider_id: string | null })
      .find((m) => m.type === 'status' && m.rider_id === null);
    expect(statusEvt).toBeDefined();

    const offers2 = await waitForOffers(backupRider.id, backupRider.token);
    expect(offers2).toHaveLength(1);
    expect(offers2[0]!.order_id).toBe(ord.id);

    const accept2Res = await app.inject({
      method: 'POST',
      url: `/api/riders/${backupRider.id}/offers/${offers2[0]!.offer_id}/accept`,
      headers: { authorization: `Bearer ${backupRider.token}` },
    });
    expect(accept2Res.statusCode).toBe(200);
    expect(accept2Res.json().order.rider_id).toBe(backupRider.id);

    const [oldRiderRow, newRiderRow] = await Promise.all([
      pool.query<{ active_orders: number }>('SELECT active_orders FROM riders WHERE id = $1', [
        silentRider.id,
      ]),
      pool.query<{ active_orders: number }>('SELECT active_orders FROM riders WHERE id = $1', [
        backupRider.id,
      ]),
    ]);
    expect(oldRiderRow.rows[0]?.active_orders).toBe(0);
    expect(newRiderRow.rows[0]?.active_orders).toBe(1);
  }, 15000);
});
