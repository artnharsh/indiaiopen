import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { Env } from '../../config/env.js';
import { withTransaction } from '../../shared/db/pool.js';
import { AppError } from '../../shared/errors/app-error.js';
import { mapOrderRow, recordOrderEvent, type OrderServiceHooks } from '../orders/orders.service.js';
import type { OrderRecord } from '../orders/orders.state-machine.js';
import { findNearbyOnlineRiders, riderIdleKey } from '../riders/riders.location.js';
import type { DispatchProducer } from './dispatch.queue.js';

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
}

export async function dispatchOrderToNearestRider(
  pool: Pool,
  redis: Redis,
  env: Env,
  producer: DispatchProducer,
  orderId: string,
  retryCount = 0,
): Promise<DispatchAttemptResult> {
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

  const nearbyRiders = await findNearbyOnlineRiders(redis, {
    lat: orderInfo.lat,
    lng: orderInfo.lng,
    radiusKm: env.DISPATCH_RADIUS_KM,
    offlineSeconds: env.RIDER_OFFLINE_SECONDS,
    limit: 2000,
  });

  if (nearbyRiders.length === 0) {
    await recordNoRiderAndRetry(pool, producer, orderId, retryCount, 'NO_ONLINE_RIDERS_IN_RADIUS');
    return { outcome: 'NO_RIDER_AVAILABLE' };
  }

  const candidateIds = nearbyRiders.map((r) => r.riderId);

  const createdOffer = await withTransaction(pool, async (client) => {
    const lockedOrderRes = await client.query<{ status: string; rider_id: string | null }>(
      `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const lockedOrder = lockedOrderRes.rows[0];
    if (!lockedOrder || lockedOrder.status !== 'READY' || lockedOrder.rider_id !== null) {
      return { status: 'SKIPPED' as const };
    }

    const existingPendingRes = await client.query<{ id: string }>(
      `SELECT id FROM dispatch_offers
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
       LIMIT 1`,
      [orderId],
    );
    if (existingPendingRes.rowCount && existingPendingRes.rowCount > 0) {
      return { status: 'SKIPPED' as const };
    }

    const priorOffersRes = await client.query<{ rider_id: string }>(
      `SELECT rider_id FROM dispatch_offers WHERE order_id = $1`,
      [orderId],
    );
    const triedRiderIds = priorOffersRes.rows.map((r) => r.rider_id);
    const nextAttemptNumber = priorOffersRes.rows.length + 1;

    const selectedRes = await client.query<{ id: string }>(
      `SELECT r.id
       FROM UNNEST($1::uuid[]) WITH ORDINALITY AS cand(id, dist_rank)
       JOIN riders r ON r.id = cand.id
       LEFT JOIN (
         SELECT rider_id, COUNT(*)::int AS cnt
         FROM dispatch_offers
         WHERE status = 'PENDING' AND expires_at > NOW()
         GROUP BY rider_id
       ) p ON p.rider_id = r.id
       WHERE r.active_orders < r.capacity
         AND (r.active_orders + COALESCE(p.cnt, 0)) < r.capacity
       ORDER BY
         (r.id = ANY($2::uuid[])) ASC,
         cand.dist_rank ASC
       LIMIT 1
       FOR UPDATE OF r SKIP LOCKED`,
      [candidateIds, triedRiderIds],
    );

    const selectedRiderId = selectedRes.rows[0]?.id;
    const selected = selectedRiderId
      ? nearbyRiders.find((r) => r.riderId === selectedRiderId)
      : undefined;

    if (!selected) {
      return { status: 'NO_RIDER_AVAILABLE' as const };
    }

    const offerRes = await client.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, attempt_number, expires_at)
       VALUES ($1, $2, 'PENDING', $3, NOW() + make_interval(secs => $4))
       ON CONFLICT (order_id, rider_id) WHERE status = 'PENDING' DO NOTHING
       RETURNING id`,
      [orderId, selected.riderId, nextAttemptNumber, env.OFFER_TIMEOUT_SECONDS],
    );

    const offerId = offerRes.rows[0]?.id;
    if (!offerId) {
      return { status: 'NO_RIDER_AVAILABLE' as const };
    }

    await recordOrderEvent(client, orderId, 'DISPATCH_OFFERED', {
      offer_id: offerId,
      rider_id: selected.riderId,
      attempt_number: nextAttemptNumber,
      distance_km: selected.distanceKm,
    });

    return {
      status: 'OFFERED' as const,
      offerId,
      riderId: selected.riderId,
    };
  });

  if (createdOffer.status === 'SKIPPED') {
    return { outcome: 'SKIPPED' };
  }

  if (createdOffer.status === 'NO_RIDER_AVAILABLE') {
    await recordNoRiderAndRetry(pool, producer, orderId, retryCount, 'NO_ELIGIBLE_RIDER_CAPACITY');
    return { outcome: 'NO_RIDER_AVAILABLE' };
  }

  await producer.enqueueOfferTimeout(
    createdOffer.offerId,
    orderId,
    createdOffer.riderId,
    env.OFFER_TIMEOUT_SECONDS * 1000,
  );

  return {
    outcome: 'OFFERED',
    offerId: createdOffer.offerId,
    riderId: createdOffer.riderId,
  };
}

async function recordNoRiderAndRetry(
  pool: Pool,
  producer: DispatchProducer,
  orderId: string,
  retryCount: number,
  reason: string,
): Promise<void> {
  if (retryCount === 0) {
    await pool.query(
      `INSERT INTO order_events (order_id, event_type, metadata)
       VALUES ($1, 'DISPATCH_NO_RIDER_AVAILABLE', $2::jsonb)`,
      [orderId, JSON.stringify({ reason })],
    );
  }

  if (retryCount < 60) {
    const backoffMs = Math.min(5000, Math.round(500 * Math.pow(1.5, Math.min(retryCount, 6))));
    await producer.enqueueDispatchOrder(orderId, backoffMs, retryCount + 1);
  }
}

export async function sweepUnassignedReadyOrders(
  pool: Pool,
  producer: DispatchProducer,
): Promise<number> {
  await withTransaction(pool, async (client) => {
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
  });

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
     ORDER BY o.ready_at ASC NULLS LAST, o.created_at ASC
     LIMIT 200`,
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

  if (result.shouldReenqueue) {
    await producer.enqueueDispatchOrder(params.orderId, 0, 0);
  }

  return { expired: result.expired, reEnqueued: result.shouldReenqueue };
}

export async function getActiveRiderOffers(pool: Pool, riderId: string): Promise<RiderOfferItem[]> {
  const res = await pool.query<RiderOfferItem>(
    `SELECT doff.id AS offer_id, doff.order_id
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
  return res.rows;
}

export async function acceptDispatchOffer(
  pool: Pool,
  riderId: string,
  offerId: string,
  hooks: OrderServiceHooks = {},
  redis?: Redis,
): Promise<AcceptOfferResult> {
  const accepted = await withTransaction(pool, async (client) => {
    const offerRes = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
      status: string;
      expires_at: Date | string;
      is_expired: boolean;
    }>(
      `SELECT id, order_id, rider_id, status, expires_at, (expires_at <= NOW()) AS is_expired
       FROM dispatch_offers
       WHERE id = $1 AND rider_id = $2
       FOR UPDATE`,
      [offerId, riderId],
    );
    const offer = offerRes.rows[0];
    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Dispatch offer not found for rider');
    }

    const isExpired =
      typeof offer.is_expired === 'boolean'
        ? offer.is_expired
        : (offer.expires_at instanceof Date
            ? offer.expires_at.getTime()
            : new Date(offer.expires_at).getTime()) <= Date.now();

    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && isExpired)) {
      if (offer.status === 'PENDING') {
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'EXPIRED', responded_at = NOW()
           WHERE id = $1 AND status = 'PENDING'`,
          [offerId],
        );
        await recordOrderEvent(client, offer.order_id, 'DISPATCH_OFFER_EXPIRED', {
          offer_id: offerId,
          rider_id: riderId,
          source: 'late_accept',
        });
      }
      return { outcome: 'EXPIRED' as const };
    }

    if (offer.status !== 'PENDING') {
      throw new AppError(
        409,
        'OFFER_NOT_PENDING',
        `Dispatch offer is no longer pending (status: ${offer.status})`,
      );
    }

    const riderRes = await client.query<{ capacity: number; active_orders: number }>(
      `SELECT capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE`,
      [riderId],
    );
    const rider = riderRes.rows[0];
    if (!rider) {
      throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
    }
    if (rider.active_orders >= rider.capacity) {
      throw new AppError(409, 'RIDER_CAPACITY_EXCEEDED', 'Rider is already at full capacity');
    }

    const orderUpdateRes = await client.query<Parameters<typeof mapOrderRow>[0]>(
      `UPDATE orders
       SET rider_id = $1, assigned_at = NOW(), updated_at = NOW()
       WHERE id = $2 AND status = 'READY' AND rider_id IS NULL
       RETURNING *`,
      [riderId, offer.order_id],
    );
    const updatedOrderRow = orderUpdateRes.rows[0];
    if (!updatedOrderRow) {
      throw new AppError(
        409,
        'ORDER_ALREADY_ASSIGNED',
        'Order is already assigned or no longer READY for pickup',
      );
    }

    const riderIncRes = await client.query<{ active_orders: number }>(
      `UPDATE riders
       SET active_orders = active_orders + 1
       WHERE id = $1 AND active_orders < capacity
       RETURNING active_orders`,
      [riderId],
    );
    if (!riderIncRes.rowCount) {
      throw new AppError(409, 'RIDER_CAPACITY_EXCEEDED', 'Rider capacity exceeded');
    }

    await client.query(
      `UPDATE dispatch_offers
       SET status = 'ACCEPTED', responded_at = NOW()
       WHERE id = $1 AND status = 'PENDING'`,
      [offerId],
    );

    await client.query(
      `UPDATE dispatch_offers
       SET status = 'CANCELLED', responded_at = NOW()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [offer.order_id, offerId],
    );

    const updatedOrder = mapOrderRow(updatedOrderRow);
    await recordOrderEvent(client, updatedOrder.id, 'RIDER_ASSIGNED', {
      offer_id: offerId,
      rider_id: riderId,
    });

    return {
      outcome: 'ACCEPTED' as const,
      result: {
        offer_id: offerId,
        order_id: updatedOrder.id,
        rider_id: riderId,
        status: 'ACCEPTED' as const,
        order: updatedOrder,
      },
    };
  });

  if (accepted.outcome === 'EXPIRED') {
    throw new AppError(409, 'OFFER_EXPIRED', 'Dispatch offer has expired');
  }

  if (redis) {
    await redis.del(riderIdleKey(riderId)).catch(() => {});
  }

  if (hooks.onOrderStatusChanged) {
    await hooks.onOrderStatusChanged(accepted.result.order);
  }

  return accepted.result;
}
