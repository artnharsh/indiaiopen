import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../src/config/env.js';
import { createDbPool } from '../src/shared/db/pool.js';
import { createRedisClient } from '../src/shared/redis/client.js';
import { buildApp } from '../src/shared/http/app.js';
import { computeWebhookSignature } from '../src/modules/payments/payments.signature.js';
import { createDispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';
import { startDispatchWorker } from '../src/modules/dispatch/dispatch.worker.js';
import { removeRiderCachedOffers } from '../src/modules/dispatch/dispatch.service.js';
import {
  invalidateRiderTrackingCache,
  publishOrderTrackingUpdate,
  publishTrackingForRiderMovement,
} from '../src/modules/tracking/tracking.service.js';
import { RIDERS_GEO_KEY, RIDERS_LAST_SEEN_KEY } from '../src/modules/riders/riders.location.js';

interface SimConfig {
  baseUrl?: string;
  riders: number;
  restaurants: number;
  customers: number;
  orders: number;
  riderCapacity: number;
  deliveryMs: number;
  timeoutMs: number;
  concurrency: number;
  pollMs: number;
  useStream: boolean;
  cleanup: boolean;
}

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx]!.toFixed(1));
}

function summarizeLatencies(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    avg: sorted.length > 0 ? Number((sum / sorted.length).toFixed(1)) : 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length > 0 ? Number(sorted[sorted.length - 1]!.toFixed(1)) : 0,
  };
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, idx: number) => Promise<void>,
) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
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
    deliveryMs: Number(process.env.SIM_DELIVERY_MS ?? 150),
    timeoutMs: Number(process.env.SIM_TIMEOUT_MS ?? 110_000),
    concurrency: Number(process.env.SIM_CONCURRENCY ?? 25),
    pollMs: Number(process.env.SIM_POLL_MS ?? 300),
    useStream: process.env.SIM_USE_STREAM === 'true' || process.env.SIM_USE_STREAM === '1',
    cleanup: process.env.SIM_CLEANUP !== 'false',
  };

  const isRemote = Boolean(cfg.baseUrl);
  const pool = isRemote ? null : createDbPool(env.DATABASE_URL, env.PG_POOL_MAX);
  const redis = isRemote ? null : createRedisClient(env.REDIS_URL);

  let embeddedApp: FastifyInstance | null = null;
  let producer: ReturnType<typeof createDispatchQueue> | null = null;
  let workerRuntime: ReturnType<typeof startDispatchWorker> | null = null;
  let baseUrl = cfg.baseUrl;

  if (!baseUrl) {
    producer = createDispatchQueue(env.REDIS_URL);
    workerRuntime = startDispatchWorker({ env, pool: pool!, redis: redis!, producer });
    embeddedApp = await buildApp({
      env: { ...env, LOG_LEVEL: 'silent' },
      pool: pool!,
      redis: redis!,
      orderHooks: {
        onOrderReady: async (orderId, coords) => {
          await producer!.enqueueDispatchOrder(orderId, 0, 0, coords);
        },
        onOrderStatusChanged: (order, cancelledOffers) => {
          void invalidateRiderTrackingCache(redis!, order.rider_id);
          if (cancelledOffers && cancelledOffers.length > 0) {
            void removeRiderCachedOffers(redis!, cancelledOffers);
          }
          void publishOrderTrackingUpdate(
            pool!,
            redis!,
            order.id,
            env.RIDER_OFFLINE_SECONDS,
            'status',
          ).catch(() => {});
          return Promise.resolve();
        },
      },
      riderLocationHooks: {
        onRiderLocationUpdated: (event) => {
          setImmediate(() => {
            void publishTrackingForRiderMovement(pool!, redis!, event).catch(() => {});
          });
          return Promise.resolve();
        },
      },
    });
    baseUrl = await embeddedApp.listen({ port: 0, host: '127.0.0.1' });
  }

  const startedAt = Date.now();
  let totalHttpRequests = 0;
  let locationPingsSent = 0;
  let offersAccepted = 0;
  let ordersDelivered = 0;
  let rateLimitHits = 0;
  let running = true;

  const orderCreateLatencies: number[] = [];
  const paymentWebhookLatencies: number[] = [];
  const orderReadyLatencies: number[] = [];
  const locationPingLatencies: number[] = [];
  const offersPollLatencies: number[] = [];
  const offerAcceptLatencies: number[] = [];
  const orderPickupLatencies: number[] = [];
  const orderDeliverLatencies: number[] = [];
  const createdOrderRefs: Array<{ id: string; token: string }> = [];
  const streamControllers: AbortController[] = [];

  async function httpJson<T>(
    url: string,
    init: RequestInit,
    latencyBucket?: number[],
  ): Promise<{ status: number; body: T }> {
    totalHttpRequests++;
    const t0 = performance.now();
    const res = await fetch(url, init);
    const body = (await res.json()) as T;
    if (latencyBucket) {
      latencyBucket.push(performance.now() - t0);
    }
    return { status: res.status, body };
  }

  try {
    console.log(
      `Starting Tomato Live simulator: ${cfg.orders} orders, ${cfg.riders} moving riders (capacity=${cfg.riderCapacity}, deliveryMs=${cfg.deliveryMs}, concurrency=${cfg.concurrency}, mode=${cfg.useStream ? 'sse-stream' : `poll-${cfg.pollMs}ms`}) against ${baseUrl}`,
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
      const res = await httpJson(
        `${baseUrl}/api/riders/${riders[i]!.id}/location`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${riders[i]!.token}`,
          },
          body: JSON.stringify(riderCoords[i]),
        },
        locationPingLatencies,
      );
      if (res.status === 429) rateLimitHits++;
      if (res.status === 200) locationPingsSent++;
    };

    await runPool(riders, cfg.concurrency, async (_, i) => sendRiderLocation(i));

    const locationInterval = setInterval(() => {
      if (!running) return;
      void runPool(riders, cfg.concurrency, async (_, i) => sendRiderLocation(i));
    }, 5000);
    locationInterval.unref();

    const inFlightFulfillments = new Set<Promise<void>>();
    const seenOfferIds = new Set<string>();

    const fulfillOrder = async (rider: Actor, orderId: string) => {
      const pickup = await httpJson(
        `${baseUrl}/api/orders/${orderId}/status`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify({ status: 'PICKED_UP' }),
        },
        orderPickupLatencies,
      );
      if (pickup.status === 429) rateLimitHits++;

      if (cfg.deliveryMs > 0) {
        await new Promise((r) => setTimeout(r, cfg.deliveryMs));
      }

      const deliver = await httpJson(
        `${baseUrl}/api/orders/${orderId}/status`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rider.token}`,
          },
          body: JSON.stringify({ status: 'DELIVERED' }),
        },
        orderDeliverLatencies,
      );
      if (deliver.status === 429) rateLimitHits++;
      if (deliver.status === 200) ordersDelivered++;
    };

    const acceptOfferAndFulfill = async (
      rider: Actor,
      offer: { offer_id: string; order_id: string },
    ) => {
      if (seenOfferIds.has(offer.offer_id)) return;
      seenOfferIds.add(offer.offer_id);

      const acceptRes = await httpJson<{ status?: string; error?: { code?: string } }>(
        `${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${rider.token}` },
        },
        offerAcceptLatencies,
      );
      if (acceptRes.status === 200) {
        offersAccepted++;
        const task = fulfillOrder(rider, offer.order_id).finally(() => {
          inFlightFulfillments.delete(task);
        });
        inFlightFulfillments.add(task);
        return;
      }

      seenOfferIds.delete(offer.offer_id);
      if (acceptRes.status === 429) {
        rateLimitHits++;
      }
    };

    if (cfg.useStream) {
      await Promise.all(
        riders.map(async (rider) => {
          const ctrl = new AbortController();
          streamControllers.push(ctrl);
          totalHttpRequests++;
          const res = await fetch(`${baseUrl}/api/riders/${rider.id}/offers/stream`, {
            headers: { authorization: `Bearer ${rider.token}` },
            signal: ctrl.signal,
          });
          if (!res.ok || !res.body) {
            throw new Error(`Offer stream failed for rider ${rider.id}: HTTP ${res.status}`);
          }
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          void (async () => {
            let buffer = '';
            try {
              while (running) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let idx: number;
                while ((idx = buffer.indexOf('\n\n')) !== -1) {
                  const frame = buffer.slice(0, idx);
                  buffer = buffer.slice(idx + 2);
                  for (const line of frame.split('\n')) {
                    if (!line.startsWith('data:')) continue;
                    const payload = JSON.parse(line.slice(5).trim()) as
                      | { type: 'snapshot'; offers: Array<{ offer_id: string; order_id: string }> }
                      | { type: 'offer'; offer_id: string; order_id: string };
                    if (payload.type === 'snapshot') {
                      for (const o of payload.offers) {
                        void acceptOfferAndFulfill(rider, o);
                      }
                    } else if (payload.type === 'offer') {
                      void acceptOfferAndFulfill(rider, {
                        offer_id: payload.offer_id,
                        order_id: payload.order_id,
                      });
                    }
                  }
                }
              }
            } catch {
              // Abort on shutdown
            }
          })();
        }),
      );
    }

    const riderWorkerLoop = cfg.useStream
      ? Promise.resolve()
      : (async () => {
          while (running && ordersDelivered < cfg.orders) {
            await runPool(riders, cfg.concurrency, async (rider) => {
              if (!running || ordersDelivered >= cfg.orders) return;
              const offersRes = await httpJson<{
                offers: Array<{ offer_id: string; order_id: string }>;
              }>(
                `${baseUrl}/api/riders/${rider.id}/offers`,
                {
                  headers: { authorization: `Bearer ${rider.token}` },
                },
                offersPollLatencies,
              );
              if (offersRes.status === 429) {
                rateLimitHits++;
                return;
              }
              for (const offer of offersRes.body.offers ?? []) {
                await acceptOfferAndFulfill(rider, offer);
              }
            });
            if (cfg.pollMs > 0) {
              await new Promise((r) => setTimeout(r, cfg.pollMs));
            }
          }
        })();

    const orderIndices = Array.from({ length: cfg.orders }, (_, i) => i);
    await runPool(orderIndices, cfg.concurrency, async (i) => {
      const cust = customers[i % customers.length]!;
      const rest = restaurants[i % restaurants.length]!;
      const amount = 250 + (i % 100);

      const createRes = await httpJson<{ id: string }>(
        `${baseUrl}/api/orders`,
        {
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
        },
        orderCreateLatencies,
      );
      if (createRes.status === 429) rateLimitHits++;
      if (createRes.status !== 201 && createRes.status !== 200) {
        throw new Error(`Order ${i} create failed: HTTP ${createRes.status}`);
      }
      const orderId = createRes.body.id;
      createdOrderRefs.push({ id: orderId, token: cust.token });

      const payRaw = JSON.stringify({
        id: `evt_sim_${startedAt}_${i}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, ts, payRaw);
      const payRes = await httpJson(
        `${baseUrl}/api/payments/webhook`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-signature': `t=${ts},v1=${sig}`,
          },
          body: payRaw,
        },
        paymentWebhookLatencies,
      );
      if (payRes.status !== 200) {
        throw new Error(`Order ${i} payment webhook failed: HTTP ${payRes.status}`);
      }

      const readyRes = await httpJson(
        `${baseUrl}/api/orders/${orderId}/status`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rest.token}`,
          },
          body: JSON.stringify({ status: 'READY' }),
        },
        orderReadyLatencies,
      );
      if (readyRes.status === 429) rateLimitHits++;
    });

    const deadline = Date.now() + cfg.timeoutMs;
    while (ordersDelivered < cfg.orders && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    running = false;
    clearInterval(locationInterval);
    for (const ctrl of streamControllers) ctrl.abort();
    await riderWorkerLoop;
    await Promise.allSettled(inFlightFulfillments);

    const elapsedMs = Date.now() - startedAt;

    let deliveredOrders = ordersDelivered;
    let doubleAssignments = 0;
    let capacityViolations = 0;
    let batchedOffers = 0;

    if (pool) {
      const [deliveredRes, doubleAssignRes, overCapRes, batchedRes] = await Promise.all([
        pool.query<{ cnt: string }>(
          "SELECT COUNT(*) AS cnt FROM orders WHERE status = 'DELIVERED'",
        ),
        pool.query<{ order_id: string }>(
          `SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1`,
        ),
        pool.query<{ id: string }>(
          'SELECT id FROM riders WHERE active_orders > capacity OR active_orders < 0',
        ),
        pool.query<{ cnt: string }>(
          `SELECT COUNT(*) AS cnt FROM order_events WHERE event_type = 'DISPATCH_OFFERED' AND (metadata->>'batched')::boolean IS TRUE`,
        ),
      ]);
      deliveredOrders = Number(deliveredRes.rows[0]?.cnt ?? 0);
      doubleAssignments = doubleAssignRes.rows.length;
      capacityViolations = overCapRes.rows.length;
      batchedOffers = Number(batchedRes.rows[0]?.cnt ?? 0);
    } else {
      let httpDelivered = 0;
      await runPool(createdOrderRefs, cfg.concurrency, async (ref) => {
        const res = await httpJson<{ status: string }>(`${baseUrl}/api/orders/${ref.id}`, {
          headers: { authorization: `Bearer ${ref.token}` },
        });
        if (res.status === 200 && res.body.status === 'DELIVERED') {
          httpDelivered++;
        }
      });
      deliveredOrders = httpDelivered;
    }

    const summary = {
      elapsedMs,
      ordersTarget: cfg.orders,
      ridersCount: cfg.riders,
      deliveredOrders,
      offersAccepted,
      locationPingsSent,
      rateLimitHits,
      doubleAssignments,
      capacityViolations,
      batchedOffers,
      totalHttpRequests,
      httpReqPerSec: Number((totalHttpRequests / (elapsedMs / 1000)).toFixed(1)),
      ordersPerSecond: Number((cfg.orders / (elapsedMs / 1000)).toFixed(2)),
      latencyMs: {
        orderCreate: summarizeLatencies(orderCreateLatencies),
        paymentWebhook: summarizeLatencies(paymentWebhookLatencies),
        orderReady: summarizeLatencies(orderReadyLatencies),
        locationPing: summarizeLatencies(locationPingLatencies),
        offersPoll: summarizeLatencies(offersPollLatencies),
        offerAccept: summarizeLatencies(offerAcceptLatencies),
        orderPickup: summarizeLatencies(orderPickupLatencies),
        orderDeliver: summarizeLatencies(orderDeliverLatencies),
      },
    };

    console.log('SIMULATOR_SUMMARY:', JSON.stringify(summary, null, 2));

    if (
      summary.deliveredOrders < cfg.orders ||
      summary.doubleAssignments > 0 ||
      summary.capacityViolations > 0
    ) {
      throw new Error(`Simulator verification failed: ${JSON.stringify(summary)}`);
    }

    if (cfg.cleanup && pool && redis && env.NODE_ENV !== 'production' && !cfg.baseUrl) {
      await pool.query('TRUNCATE users CASCADE');
      const [posKeys, idleKeys, activeKeys, offerKeys, syncedKeys] = await Promise.all([
        redis.keys('rider:pos:*'),
        redis.keys('rider:idle:*'),
        redis.keys('rider:active_orders:*'),
        redis.keys('rider:offers:*'),
        redis.keys('rider:offers_synced:*'),
      ]);
      const delKeys = [
        RIDERS_GEO_KEY,
        RIDERS_LAST_SEEN_KEY,
        ...posKeys,
        ...idleKeys,
        ...activeKeys,
        ...offerKeys,
        ...syncedKeys,
      ];
      if (delKeys.length > 0) await redis.del(...delKeys);
    }
  } finally {
    running = false;
    for (const ctrl of streamControllers) ctrl.abort();
    if (embeddedApp) await embeddedApp.close();
    if (workerRuntime) await workerRuntime.close();
    if (producer) await producer.close();
    if (redis) await redis.quit();
    if (pool) await pool.end();
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
