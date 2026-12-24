import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../src/config/env.js';
import { createDbPool } from '../src/shared/db/pool.js';
import { createRedisClient } from '../src/shared/redis/client.js';
import { buildApp } from '../src/shared/http/app.js';
import { computeWebhookSignature } from '../src/modules/payments/payments.signature.js';
import { createDispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';
import { startDispatchWorker } from '../src/modules/dispatch/dispatch.worker.js';
import {
  publishOrderTrackingUpdate,
  publishTrackingForRiderMovement,
} from '../src/modules/tracking/tracking.service.js';
import {
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_KEY,
} from '../src/modules/riders/riders.location.js';

interface SimConfig {
  baseUrl?: string;
  riders: number;
  restaurants: number;
  customers: number;
  orders: number;
  riderCapacity: number;
  cleanup: boolean;
}

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<void>) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
}

async function httpJson<T>(url: string, init: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

async function main(): Promise<void> {
  const env = loadEnv();
  const cfg: SimConfig = {
    baseUrl: process.env.SIM_BASE_URL,
    riders: Number(process.env.SIM_RIDERS ?? 100),
    restaurants: Number(process.env.SIM_RESTAURANTS ?? 10),
    customers: Number(process.env.SIM_CUSTOMERS ?? 100),
    orders: Number(process.env.SIM_ORDERS ?? 200),
    riderCapacity: Number(process.env.SIM_RIDER_CAPACITY ?? 2),
    cleanup: process.env.SIM_CLEANUP !== 'false',
  };

  const pool = createDbPool(env.DATABASE_URL);
  const redis = createRedisClient(env.REDIS_URL);

  let embeddedApp: FastifyInstance | null = null;
  let producer: ReturnType<typeof createDispatchQueue> | null = null;
  let workerRuntime: ReturnType<typeof startDispatchWorker> | null = null;
  let baseUrl = cfg.baseUrl;

  if (!baseUrl) {
    producer = createDispatchQueue(env.REDIS_URL);
    workerRuntime = startDispatchWorker({ env, pool, redis, producer });
    embeddedApp = await buildApp({
      env: { ...env, LOG_LEVEL: 'error' },
      pool,
      redis,
      orderHooks: {
        onOrderReady: async (orderId) => {
          await producer!.enqueueDispatchOrder(orderId);
        },
        onOrderStatusChanged: async (order) => {
          await publishOrderTrackingUpdate(
            pool,
            redis,
            order.id,
            env.RIDER_OFFLINE_SECONDS,
            'status',
          );
        },
      },
      riderLocationHooks: {
        onRiderLocationUpdated: async (event) => {
          await publishTrackingForRiderMovement(pool, redis, event);
        },
      },
    });
    baseUrl = await embeddedApp.listen({ port: 0, host: '127.0.0.1' });
  }

  const startedAt = Date.now();
  let locationPingsSent = 0;
  let offersAccepted = 0;
  let ordersDelivered = 0;
  let rateLimitHits = 0;
  let running = true;

  try {
    console.log(
      `Starting Tomato Live simulator: ${cfg.orders} orders, ${cfg.riders} moving riders (capacity=${cfg.riderCapacity}) against ${baseUrl}`,
    );

    const actorsRes = await httpJson<{
      riders: Actor[];
      restaurants: Actor[];
      customers: Actor[];
    }>(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: cfg.riders,
        restaurants: cfg.restaurants,
        customers: cfg.customers,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: cfg.riderCapacity,
      }),
    });

    if (actorsRes.status !== 201) {
      throw new Error(`Failed to seed actors: HTTP ${actorsRes.status}`);
    }

    const { riders, restaurants, customers } = actorsRes.body;
    const riderCoords = riders.map((_, i) => ({
      lat: 12.9716 + ((i % 10) - 5) * 0.002,
      lng: 77.5946 + (Math.floor(i / 10) - 5) * 0.002,
    }));

    const sendRiderLocation = async (i: number) => {
      riderCoords[i]!.lat += (Math.random() - 0.5) * 0.0004;
      riderCoords[i]!.lng += (Math.random() - 0.5) * 0.0004;
      const res = await httpJson(`${baseUrl}/api/riders/${riders[i]!.id}/location`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${riders[i]!.token}`,
        },
        body: JSON.stringify(riderCoords[i]),
      });
      if (res.status === 429) rateLimitHits++;
      if (res.status === 200) locationPingsSent++;
    };

    // Initial position ping for all 100 riders
    await runPool(riders, 25, async (_, i) => sendRiderLocation(i));

    // Continuous 5s-cadence moving rider pings in background
    const locationInterval = setInterval(() => {
      if (!running) return;
      void runPool(riders, 25, async (_, i) => sendRiderLocation(i));
    }, 5000);
    locationInterval.unref();

    // Rider fulfillment loop: poll offers -> accept -> pickup -> deliver
    const inFlightFulfillments = new Set<Promise<void>>();
    const fulfillOrder = async (rider: Actor, orderId: string) => {
      const pickup = await httpJson(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      if (pickup.status === 429) rateLimitHits++;

      await new Promise((r) => setTimeout(r, 150));

      const deliver = await httpJson(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${rider.token}`,
        },
        body: JSON.stringify({ status: 'DELIVERED' }),
      });
      if (deliver.status === 429) rateLimitHits++;
      if (deliver.status === 200) ordersDelivered++;
    };

    const riderWorkerLoop = (async () => {
      while (running && ordersDelivered < cfg.orders) {
        await runPool(riders, 25, async (rider) => {
          if (!running || ordersDelivered >= cfg.orders) return;
          const offersRes = await httpJson<{
            offers: Array<{ offer_id: string; order_id: string }>;
          }>(`${baseUrl}/api/riders/${rider.id}/offers`, {
            headers: { authorization: `Bearer ${rider.token}` },
          });
          if (offersRes.status === 429) {
            rateLimitHits++;
            return;
          }
          for (const offer of offersRes.body.offers ?? []) {
            const acceptRes = await httpJson<{ status?: string }>(
              `${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              {
                method: 'POST',
                headers: { authorization: `Bearer ${rider.token}` },
              },
            );
            if (acceptRes.status === 429) {
              rateLimitHits++;
              continue;
            }
            if (acceptRes.status === 200) {
              offersAccepted++;
              const task = fulfillOrder(rider, offer.order_id).finally(() => {
                inFlightFulfillments.delete(task);
              });
              inFlightFulfillments.add(task);
            }
          }
        });
        await new Promise((r) => setTimeout(r, 300));
      }
    })();

    // Create, pay, and mark READY for all orders concurrently
    const orderIndices = Array.from({ length: cfg.orders }, (_, i) => i);
    await runPool(orderIndices, 25, async (i) => {
      const cust = customers[i % customers.length]!;
      const rest = restaurants[i % restaurants.length]!;
      const amount = 250 + (i % 100);

      const createRes = await httpJson<{ id: string }>(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cust.token}`,
          'idempotency-key': `sim-order-${startedAt}-${i}`,
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          total: amount,
          delivery: {
            lat: 12.9716 + ((i % 7) - 3) * 0.003,
            lng: 77.5946 + ((i % 5) - 2) * 0.003,
          },
        }),
      });
      if (createRes.status === 429) rateLimitHits++;
      if (createRes.status !== 201 && createRes.status !== 200) {
        throw new Error(`Order ${i} create failed: HTTP ${createRes.status}`);
      }
      const orderId = createRes.body.id;

      const payRaw = JSON.stringify({
        id: `evt_sim_${startedAt}_${i}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, ts, payRaw);
      const payRes = await httpJson(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-signature': `t=${ts},v1=${sig}`,
        },
        body: payRaw,
      });
      if (payRes.status !== 200) {
        throw new Error(`Order ${i} payment webhook failed: HTTP ${payRes.status}`);
      }

      const readyRes = await httpJson(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${rest.token}`,
        },
        body: JSON.stringify({ status: 'READY' }),
      });
      if (readyRes.status === 429) rateLimitHits++;
    });

    // Wait up to 90s for all orders to finish delivery
    const deadline = Date.now() + 90_000;
    while (ordersDelivered < cfg.orders && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }

    running = false;
    clearInterval(locationInterval);
    await riderWorkerLoop;
    await Promise.allSettled(inFlightFulfillments);

    const elapsedMs = Date.now() - startedAt;

    const [totalRes, deliveredRes, doubleAssignRes, overCapRes] = await Promise.all([
      pool.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM orders'),
      pool.query<{ cnt: string }>("SELECT COUNT(*) AS cnt FROM orders WHERE status = 'DELIVERED'"),
      pool.query<{ order_id: string }>(
        `SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1`,
      ),
      pool.query<{ id: string }>(
        'SELECT id FROM riders WHERE active_orders > capacity OR active_orders < 0',
      ),
    ]);

    const summary = {
      elapsedMs,
      ordersTarget: cfg.orders,
      ridersCount: cfg.riders,
      totalOrdersInDb: Number(totalRes.rows[0]?.cnt ?? 0),
      deliveredOrdersInDb: Number(deliveredRes.rows[0]?.cnt ?? 0),
      offersAccepted,
      locationPingsSent,
      rateLimitHits,
      doubleAssignments: doubleAssignRes.rows.length,
      capacityViolations: overCapRes.rows.length,
      ordersPerSecond: Number((cfg.orders / (elapsedMs / 1000)).toFixed(2)),
    };

    console.log('SIMULATOR_SUMMARY:', JSON.stringify(summary, null, 2));

    if (
      summary.deliveredOrdersInDb < cfg.orders ||
      summary.doubleAssignments > 0 ||
      summary.capacityViolations > 0
    ) {
      throw new Error(`Simulator verification failed: ${JSON.stringify(summary)}`);
    }

    if (cfg.cleanup && env.NODE_ENV !== 'production' && !cfg.baseUrl) {
      await pool.query('TRUNCATE users CASCADE');
      const posKeys = await redis.keys('rider:pos:*');
      const delKeys = [RIDERS_GEO_KEY, RIDERS_LAST_SEEN_KEY, ...posKeys];
      if (delKeys.length > 0) await redis.del(...delKeys);
    }
  } finally {
    running = false;
    if (embeddedApp) await embeddedApp.close();
    if (workerRuntime) await workerRuntime.close();
    if (producer) await producer.close();
    await redis.quit();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
