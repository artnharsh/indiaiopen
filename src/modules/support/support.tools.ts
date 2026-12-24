import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { AuthActor } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import { getOrderById } from '../orders/orders.service.js';
import { getRiderLocation } from '../riders/riders.location.js';
import { getOrderTrackingSnapshot } from '../tracking/tracking.service.js';
import {
  classifyOrderDelay,
  type DelayClassificationResult,
} from './support.classifier.js';

export interface SupportToolContext {
  pool: Pool;
  redis: Redis;
  actor: AuthActor;
  offlineSeconds: number;
}

export async function toolGetLatestCustomerOrder(ctx: SupportToolContext) {
  const res = await ctx.pool.query<{ id: string; status: string; created_at: Date }>(
    `SELECT id, status, created_at
     FROM orders
     WHERE customer_id = $1
     ORDER BY created_at DESC
     LIMIT 1`,
    [ctx.actor.id],
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'No orders found for this customer');
  }
  return {
    order_id: row.id,
    status: row.status,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function toolGetOrderStatus(ctx: SupportToolContext, orderId: string) {
  const order = await getOrderById(ctx.pool, orderId, ctx.actor);
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    total: order.total,
    rider_id: order.rider_id,
    created_at: order.created_at,
    ready_at: order.ready_at,
    assigned_at: order.assigned_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    cancellation_reason: order.cancellation_reason,
  };
}

export async function toolGetDispatchHistory(ctx: SupportToolContext, orderId: string) {
  await getOrderById(ctx.pool, orderId, ctx.actor);

  const [offersRes, eventsRes] = await Promise.all([
    ctx.pool.query<{
      id: string;
      rider_id: string;
      status: string;
      attempt_number: number;
      expires_at: Date;
    }>(
      `SELECT id, rider_id, status, attempt_number, expires_at
       FROM dispatch_offers
       WHERE order_id = $1
       ORDER BY attempt_number ASC`,
      [orderId],
    ),
    ctx.pool.query<{
      event_type: string;
      metadata: Record<string, unknown>;
      created_at: Date;
    }>(
      `SELECT event_type, metadata, created_at
       FROM order_events
       WHERE order_id = $1
       ORDER BY created_at DESC
       LIMIT 15`,
      [orderId],
    ),
  ]);

  const pendingOffers = offersRes.rows.filter((o) => o.status === 'PENDING').length;
  const expiredOffers = offersRes.rows.filter((o) => o.status === 'EXPIRED').length;
  const noRiderEvents = eventsRes.rows.filter(
    (e) => e.event_type === 'DISPATCH_NO_RIDER_AVAILABLE',
  ).length;

  return {
    order_id: orderId,
    total_offers: offersRes.rows.length,
    pending_offers: pendingOffers,
    expired_offers: expiredOffers,
    no_rider_events: noRiderEvents,
    recent_events: eventsRes.rows.map((e) => ({
      event_type: e.event_type,
      metadata: e.metadata,
      created_at:
        e.created_at instanceof Date ? e.created_at.toISOString() : String(e.created_at),
    })),
  };
}

export async function toolGetRiderLocationAndEta(ctx: SupportToolContext, orderId: string) {
  const snapshot = await getOrderTrackingSnapshot(
    ctx.pool,
    ctx.redis,
    orderId,
    ctx.offlineSeconds,
    ctx.actor,
    'snapshot',
  );

  const riderSnap = snapshot.rider_id
    ? await getRiderLocation(ctx.redis, snapshot.rider_id, ctx.offlineSeconds)
    : null;

  return {
    order_id: snapshot.order_id,
    status: snapshot.status,
    rider_id: snapshot.rider_id,
    rider_online: riderSnap ? riderSnap.online : null,
    rider_location: snapshot.rider_location,
    eta_seconds: snapshot.eta_seconds,
  };
}

export async function toolClassifyDelayReason(
  ctx: SupportToolContext,
  orderId: string,
): Promise<DelayClassificationResult> {
  const order = await getOrderById(ctx.pool, orderId, ctx.actor);
  const [dispatch, riderSnap] = await Promise.all([
    toolGetDispatchHistory(ctx, orderId),
    order.rider_id
      ? getRiderLocation(ctx.redis, order.rider_id, ctx.offlineSeconds)
      : Promise.resolve(null),
  ]);

  return classifyOrderDelay({
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    rider_online: riderSnap ? riderSnap.online : null,
    created_at: order.created_at,
    updated_at: order.updated_at,
    ready_at: order.ready_at,
    assigned_at: order.assigned_at,
    picked_up_at: order.picked_up_at,
    pending_offers_count: dispatch.pending_offers,
    expired_offers_count: dispatch.expired_offers,
    no_rider_events_count: dispatch.no_rider_events,
  });
}
