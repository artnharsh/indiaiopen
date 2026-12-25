import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { Env } from '../../config/env.js';
import { withTransaction } from '../../shared/db/pool.js';
import { AppError } from '../../shared/errors/app-error.js';
import { mapOrderRow, recordOrderEvent, type OrderServiceHooks } from '../orders/orders.service.js';
import type { OrderRecord } from '../orders/orders.state-machine.js';
import { findNearbyOnlineRiders, RIDERS_LAST_SEEN_KEY } from '../riders/riders.location.js';
import {
  invalidateRiderTrackingCache,
  publishOrderTrackingUpdate,
} from '../tracking/tracking.service.js';
import type { DispatchProducer } from './dispatch.queue.js';

export function riderOffersKey(riderId: string): string {
  return `rider:offers:${riderId}`;
}

export function riderOffersSyncedKey(riderId: string): string {
  return `rider:offers_synced:${riderId}`;
}

export function riderOffersStreamChannel(riderId: string): string {
  return `rider:offers:stream:${riderId}`;
}

export async function removeRiderCachedOffers(
  redis: Redis | undefined,
  items: Array<{ offer_id: string; rider_id: string }>,
): Promise<void> {
  if (!redis || items.length === 0 || typeof redis.pipeline !== 'function') {
    return;
  }
  const pipeline = redis.pipeline();
  for (const item of items) {
    pipeline.hdel(riderOffersKey(item.rider_id), item.offer_id);
  }
  await pipeline.exec().catch(() => {});
}

async function cacheNewRiderOffer(
  redis: Redis,
  riderId: string,
  offerId: string,
  orderId: string,
  expiresAtMs: number,
  ttlSeconds: number,
): Promise<void> {
  if (typeof redis.pipeline !== 'function') {
    return;
  }
  const key = riderOffersKey(riderId);
  const pipeline = redis.pipeline();
  pipeline.hset(key, offerId, `${orderId}|${expiresAtMs}`);
  pipeline.expire(key, ttlSeconds + 30);
  pipeline.publish(
    riderOffersStreamChannel(riderId),
    JSON.stringify({ type: 'offer', offer_id: offerId, order_id: orderId }),
  );
  await pipeline.exec().catch(() => {});
}

export interface RiderOfferItem {
  offer_id: string;
  order_id: string;
}

export interface AcceptOfferResult {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: 'ACCEPTED';
  order: OrderRecord;
}

export interface DispatchAttemptResult {
  outcome: 'OFFERED' | 'SKIPPED' | 'NO_RIDER_AVAILABLE';
  offerId?: string;
  riderId?: string;
  batched?: boolean;
}

export async function dispatchOrderToNearestRider(
  pool: Pool,
  redis: Redis,
  env: Env,
  producer: DispatchProducer,
  orderId: string,
  _retryCount = 0,
  restaurantCoords?: { lat: number; lng: number },
): Promise<DispatchAttemptResult> {
  let lat = restaurantCoords?.lat;
  let lng = restaurantCoords?.lng;

  if (lat === undefined || lng === undefined) {
    const orderLocationRes = await pool.query<{
      id: string;
      status: string;
      rider_id: string | null;
      lat: number;
      lng: number;
    }>(
      `SELECT o.id, o.status, o.rider_id, r.lat, r.lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    );

    const orderInfo = orderLocationRes.rows[0];
    if (!orderInfo || orderInfo.status !== 'READY' || orderInfo.rider_id !== null) {
      return { outcome: 'SKIPPED' };
    }
    lat = orderInfo.lat;
    lng = orderInfo.lng;
  }

  const nearbyRiders = await findNearbyOnlineRiders(redis, {
    lat,
    lng,
    radiusKm: env.DISPATCH_RADIUS_KM,
    offlineSeconds: env.RIDER_OFFLINE_SECONDS,
    limit: 2000,
  });

  if (nearbyRiders.length === 0) {
    await recordNoRiderAvailable(pool, orderId, 'NO_ONLINE_RIDERS_IN_RADIUS');
    return { outcome: 'NO_RIDER_AVAILABLE' };
  }

  const candidateIds = nearbyRiders.map((r) => r.riderId);
  const candidateDistances = nearbyRiders.map((r) => r.distanceKm);

  const createdOfferRes = await pool.query<{
    outcome: 'OFFERED' | 'SKIPPED' | 'NO_RIDER_AVAILABLE';
    offer_id: string | null;
    rider_id: string | null;
    expires_at_ms: string | number | null;
    batched: boolean | null;
  }>(
    `SELECT outcome, offer_id, rider_id, expires_at_ms, batched
     FROM fast_dispatch_offer($1::uuid, $2::uuid[], $3::double precision[], $4::int)`,
    [orderId, candidateIds, candidateDistances, env.OFFER_TIMEOUT_SECONDS],
  );

  const createdOffer = createdOfferRes.rows[0];
  if (!createdOffer || createdOffer.outcome === 'SKIPPED') {
    return { outcome: 'SKIPPED' };
  }

  if (
    createdOffer.outcome === 'NO_RIDER_AVAILABLE' ||
    !createdOffer.offer_id ||
    !createdOffer.rider_id
  ) {
    await recordNoRiderAvailable(pool, orderId, 'NO_ELIGIBLE_RIDER_CAPACITY');
    return { outcome: 'NO_RIDER_AVAILABLE' };
  }

  const expiresAtMs = createdOffer.expires_at_ms
    ? Number(createdOffer.expires_at_ms)
    : Date.now() + env.OFFER_TIMEOUT_SECONDS * 1000;

  await Promise.all([
    cacheNewRiderOffer(
      redis,
      createdOffer.rider_id,
      createdOffer.offer_id,
      orderId,
      expiresAtMs,
      env.OFFER_TIMEOUT_SECONDS,
    ),
    producer.enqueueOfferTimeout(
      createdOffer.offer_id,
      orderId,
      createdOffer.rider_id,
      env.OFFER_TIMEOUT_SECONDS * 1000,
    ),
  ]);

  return {
    outcome: 'OFFERED',
    offerId: createdOffer.offer_id,
    riderId: createdOffer.rider_id,
    batched: Boolean(createdOffer.batched),
  };
}

async function recordNoRiderAvailable(pool: Pool, orderId: string, reason: string): Promise<void> {
  await pool.query(
    `INSERT INTO order_events (order_id, event_type, metadata)
     SELECT $1, 'DISPATCH_NO_RIDER_AVAILABLE', $2::jsonb
     WHERE NOT EXISTS (
       SELECT 1 FROM order_events
       WHERE order_id = $1 AND event_type = 'DISPATCH_NO_RIDER_AVAILABLE'
     )`,
    [orderId, JSON.stringify({ reason })],
  );
}

export async function releaseOfflinePrePickupOrders(
  pool: Pool,
  redis: Redis,
  producer: DispatchProducer,
  offlineSeconds: number,
  nowMs: number = Date.now(),
): Promise<number> {
  const candidatesRes = await pool.query<{ id: string; rider_id: string }>(
    `SELECT id, rider_id
     FROM orders
     WHERE status = 'READY'
       AND rider_id IS NOT NULL
       AND assigned_at <= NOW() - make_interval(secs => $1::int)
     ORDER BY assigned_at ASC
     LIMIT 100`,
    [offlineSeconds],
  );

  if (candidatesRes.rows.length === 0) {
    return 0;
  }

  const riderIds = Array.from(new Set(candidatesRes.rows.map((r) => r.rider_id)));
  const scores = await redis.zmscore(RIDERS_LAST_SEEN_KEY, ...riderIds);
  const cutoffMs = nowMs - offlineSeconds * 1000;
  const offlineRiders = new Set<string>();

  for (let i = 0; i < riderIds.length; i++) {
    const score = scores[i];
    if (!score || Number(score) <= cutoffMs) {
      offlineRiders.add(riderIds[i]!);
    }
  }

  if (offlineRiders.size === 0) {
    return 0;
  }

  let releasedCount = 0;
  for (const row of candidatesRes.rows) {
    if (!offlineRiders.has(row.rider_id)) continue;

    const released = await withTransaction(pool, async (client) => {
      const upd = await client.query<{ id: string }>(
        `UPDATE orders
         SET rider_id = NULL, assigned_at = NULL, updated_at = NOW()
         WHERE id = $1 AND status = 'READY' AND rider_id = $2
         RETURNING id`,
        [row.id, row.rider_id],
      );
      if (!upd.rowCount) {
        return false;
      }

      await client.query(
        `UPDATE riders
         SET active_orders = GREATEST(0, active_orders - 1)
         WHERE id = $1`,
        [row.rider_id],
      );
      await client.query(
        `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'ACCEPTED'`,
        [row.id],
      );
      await recordOrderEvent(client, row.id, 'RIDER_OFFLINE_REASSIGNED', {
        previous_rider_id: row.rider_id,
      });
      return true;
    });

    if (released) {
      releasedCount++;
      await invalidateRiderTrackingCache(redis, row.rider_id);
      if (typeof redis.publish === 'function') {
        await publishOrderTrackingUpdate(pool, redis, row.id, offlineSeconds, 'status').catch(
          (err) => {
            console.error('Failed to publish tracking update after offline rider release:', err);
          },
        );
      }
      await producer.enqueueDispatchOrder(row.id, 0, 0);
    }
  }

  return releasedCount;
}

export async function sweepUnassignedReadyOrders(
  pool: Pool,
  producer: DispatchProducer,
  redis?: Redis,
): Promise<number> {
  const expiredRows = await withTransaction(pool, async (client) => {
    const expiredOffers = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
    }>(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE status = 'PENDING' AND expires_at <= NOW()
       RETURNING id, order_id, rider_id`,
    );

    for (const exp of expiredOffers.rows) {
      await recordOrderEvent(client, exp.order_id, 'DISPATCH_OFFER_EXPIRED', {
        offer_id: exp.id,
        rider_id: exp.rider_id,
        source: 'sweeper',
      });
    }
    return expiredOffers.rows;
  });

  if (redis && expiredRows.length > 0) {
    await removeRiderCachedOffers(
      redis,
      expiredRows.map((e) => ({ offer_id: e.id, rider_id: e.rider_id })),
    );
  }

  const res = await pool.query<{ id: string }>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM dispatch_offers doff
         WHERE doff.order_id = o.id
           AND doff.status = 'PENDING'
           AND doff.expires_at > NOW()
       )
     ORDER BY
       EXISTS (
         SELECT 1
         FROM order_events oe
         WHERE oe.order_id = o.id
           AND oe.event_type = 'DISPATCH_NO_RIDER_AVAILABLE'
       ) ASC,
       o.ready_at ASC NULLS LAST,
       o.created_at ASC
     LIMIT 1000`,
  );

  for (const row of res.rows) {
    await producer.enqueueDispatchOrder(row.id, 0, 0);
  }
  return res.rows.length;
}

export async function handleOfferTimeout(
  pool: Pool,
  producer: DispatchProducer,
  params: { offerId: string; orderId: string; riderId: string },
  redis?: Redis,
): Promise<{ expired: boolean; reEnqueued: boolean }> {
  const result = await withTransaction(pool, async (client) => {
    const expiredRes = await client.query<{ id: string }>(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1 AND status = 'PENDING'
       RETURNING id`,
      [params.offerId],
    );

    if (!expiredRes.rowCount) {
      return { expired: false, shouldReenqueue: false };
    }

    await recordOrderEvent(client, params.orderId, 'DISPATCH_OFFER_EXPIRED', {
      offer_id: params.offerId,
      rider_id: params.riderId,
    });

    const orderRes = await client.query<{ status: string; rider_id: string | null }>(
      `SELECT status, rider_id FROM orders WHERE id = $1`,
      [params.orderId],
    );
    const order = orderRes.rows[0];
    const shouldReenqueue = Boolean(order && order.status === 'READY' && order.rider_id === null);

    return { expired: true, shouldReenqueue };
  });

  if (result.expired && redis) {
    await removeRiderCachedOffers(redis, [{ offer_id: params.offerId, rider_id: params.riderId }]);
  }

  if (result.shouldReenqueue) {
    await producer.enqueueDispatchOrder(params.orderId, 0, 0);
  }

  return { expired: result.expired, reEnqueued: result.shouldReenqueue };
}

export async function getActiveRiderOffers(
  pool: Pool,
  riderId: string,
  redis?: Redis,
): Promise<RiderOfferItem[]> {
  if (redis && typeof redis.get === 'function' && typeof redis.hgetall === 'function') {
    const synced = await redis.get(riderOffersSyncedKey(riderId));
    if (synced === '1') {
      const entries = await redis.hgetall(riderOffersKey(riderId));
      const now = Date.now();
      const offers: RiderOfferItem[] = [];
      const expiredIds: string[] = [];

      for (const [offerId, packed] of Object.entries(entries)) {
        const sep = packed.indexOf('|');
        if (sep === -1) continue;
        const orderId = packed.slice(0, sep);
        const expiresAtMs = Number(packed.slice(sep + 1));
        if (Number.isFinite(expiresAtMs) && expiresAtMs > now) {
          offers.push({ offer_id: offerId, order_id: orderId });
        } else {
          expiredIds.push(offerId);
        }
      }

      if (expiredIds.length > 0 && typeof redis.hdel === 'function') {
        void redis.hdel(riderOffersKey(riderId), ...expiredIds).catch(() => {});
      }
      return offers;
    }
  }

  const res = await pool.query<RiderOfferItem & { expires_at_ms?: string | number }>(
    `SELECT doff.id AS offer_id,
            doff.order_id,
            FLOOR(EXTRACT(EPOCH FROM doff.expires_at) * 1000)::bigint AS expires_at_ms
     FROM dispatch_offers doff
     JOIN orders o ON o.id = doff.order_id
     WHERE doff.rider_id = $1
       AND doff.status = 'PENDING'
       AND doff.expires_at > NOW()
       AND o.status = 'READY'
       AND o.rider_id IS NULL
     ORDER BY doff.created_at ASC`,
    [riderId],
  );

  if (redis && typeof redis.pipeline === 'function') {
    const pipeline = redis.pipeline();
    const key = riderOffersKey(riderId);
    for (const row of res.rows) {
      const exp = row.expires_at_ms ? Number(row.expires_at_ms) : Date.now() + 30_000;
      pipeline.hset(key, row.offer_id, `${row.order_id}|${exp}`);
    }
    if (res.rows.length > 0) {
      pipeline.expire(key, 60);
    }
    pipeline.set(riderOffersSyncedKey(riderId), '1', 'EX', 30);
    await pipeline.exec().catch(() => {});
  }

  return res.rows.map((r) => ({ offer_id: r.offer_id, order_id: r.order_id }));
}

export async function acceptDispatchOffer(
  pool: Pool,
  riderId: string,
  offerId: string,
  hooks: OrderServiceHooks = {},
  redis?: Redis,
): Promise<AcceptOfferResult> {
  const res = await pool.query<{
    outcome:
      | 'NOT_FOUND'
      | 'EXPIRED'
      | 'NOT_PENDING'
      | 'RIDER_NOT_FOUND'
      | 'CAPACITY_EXCEEDED'
      | 'ALREADY_ASSIGNED'
      | 'ACCEPTED';
    offer_status: string | null;
    order_json: Parameters<typeof mapOrderRow>[0] | null;
    cancelled_offers: Array<{ offer_id: string; rider_id: string }> | null;
  }>(
    `SELECT outcome, offer_status, order_json, cancelled_offers
     FROM fast_accept_dispatch_offer($1::uuid, $2::uuid)`,
    [riderId, offerId],
  );

  const row = res.rows[0];
  if (!row || row.outcome === 'NOT_FOUND') {
    throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found for rider');
  }
  if (row.outcome === 'EXPIRED') {
    if (redis) {
      await removeRiderCachedOffers(redis, [{ offer_id: offerId, rider_id: riderId }]);
    }
    throw new AppError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired');
  }
  if (row.outcome === 'NOT_PENDING') {
    if (redis) {
      await removeRiderCachedOffers(redis, [{ offer_id: offerId, rider_id: riderId }]);
    }
    throw new AppError(
      409,
      'OFFER_NOT_PENDING',
      `Dispatch offer is no longer pending (status: ${row.offer_status ?? 'UNKNOWN'})`,
    );
  }
  if (row.outcome === 'RIDER_NOT_FOUND') {
    throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
  }
  if (row.outcome === 'CAPACITY_EXCEEDED') {
    throw new AppError(409, 'RIDER_CAPACITY_EXCEEDED', 'Rider is already at full capacity');
  }
  if (row.outcome === 'ALREADY_ASSIGNED' || !row.order_json) {
    if (redis) {
      await removeRiderCachedOffers(redis, [{ offer_id: offerId, rider_id: riderId }]);
    }
    throw new AppError(
      409,
      'ORDER_ALREADY_ASSIGNED',
      'Order is already assigned or no longer READY for pickup',
    );
  }

  const updatedOrder = mapOrderRow(row.order_json);

  if (redis) {
    const toRemove = [{ offer_id: offerId, rider_id: riderId }, ...(row.cancelled_offers ?? [])];
    await Promise.all([
      removeRiderCachedOffers(redis, toRemove),
      invalidateRiderTrackingCache(redis, riderId),
    ]);
  }

  if (hooks.onOrderStatusChanged) {
    await hooks.onOrderStatusChanged(updatedOrder);
  }

  return {
    offer_id: offerId,
    order_id: updatedOrder.id,
    rider_id: riderId,
    status: 'ACCEPTED',
    order: updatedOrder,
  };
}
