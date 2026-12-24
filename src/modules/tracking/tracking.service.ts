import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { AuthActor } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import { assertOrderOwnership, type OrderStatus } from '../orders/orders.state-machine.js';
import { getRiderLocation } from '../riders/riders.location.js';
import { computeOrderEtaSeconds } from './tracking.eta.js';

export function orderTrackChannel(orderId: string): string {
  return `order:track:${orderId}`;
}

export interface TrackingEventPayload {
  type: 'snapshot' | 'status' | 'location';
  order_id: string;
  status: OrderStatus;
  rider_id: string | null;
  rider_location: { lat: number; lng: number } | null;
  eta_seconds: number;
  updated_at: string;
}

interface OrderTrackingRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  delivery_lat: number;
  delivery_lng: number;
  rest_lat: number;
  rest_lng: number;
  updated_at: Date | string;
}

export async function getOrderTrackingSnapshot(
  pool: Pool,
  redis: Redis,
  orderId: string,
  offlineSeconds: number,
  actor?: AuthActor,
  eventType: 'snapshot' | 'status' | 'location' = 'snapshot',
): Promise<TrackingEventPayload> {
  const res = await pool.query<OrderTrackingRow>(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status,
            o.delivery_lat, o.delivery_lng,
            r.lat AS rest_lat, r.lng AS rest_lng,
            o.updated_at
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  if (actor) {
    assertOrderOwnership(actor, {
      id: row.id,
      customer_id: row.customer_id,
      restaurant_id: row.restaurant_id,
      rider_id: row.rider_id,
      status: row.status,
      payment_status: 'PENDING',
      total: 0,
      delivery_lat: row.delivery_lat,
      delivery_lng: row.delivery_lng,
      items: [],
      ready_at: null,
      assigned_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      cancellation_reason: null,
      created_at: '',
      updated_at: '',
    });
  }

  const shouldExposeRiderLocation =
    Boolean(row.rider_id) && row.status !== 'DELIVERED' && row.status !== 'CANCELLED';

  const riderSnap = shouldExposeRiderLocation
    ? await getRiderLocation(redis, row.rider_id!, offlineSeconds)
    : null;

  const etaSeconds = computeOrderEtaSeconds({
    status: row.status,
    restaurantLat: Number(row.rest_lat),
    restaurantLng: Number(row.rest_lng),
    deliveryLat: Number(row.delivery_lat),
    deliveryLng: Number(row.delivery_lng),
    riderLat: riderSnap ? riderSnap.lat : null,
    riderLng: riderSnap ? riderSnap.lng : null,
    hasRider: Boolean(row.rider_id),
  });

  const updatedAt =
    row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at);

  return {
    type: eventType,
    order_id: row.id,
    status: row.status,
    rider_id: row.rider_id,
    rider_location: riderSnap ? { lat: riderSnap.lat, lng: riderSnap.lng } : null,
    eta_seconds: etaSeconds,
    updated_at: updatedAt,
  };
}

export async function publishOrderTrackingUpdate(
  pool: Pool,
  redis: Redis,
  orderId: string,
  offlineSeconds: number,
  eventType: 'status' | 'location' = 'status',
): Promise<void> {
  const snapshot = await getOrderTrackingSnapshot(
    pool,
    redis,
    orderId,
    offlineSeconds,
    undefined,
    eventType,
  );
  await redis.publish(orderTrackChannel(orderId), JSON.stringify(snapshot));
}

export async function publishTrackingForRiderMovement(
  pool: Pool,
  redis: Redis,
  event: { riderId: string; lat: number; lng: number; updatedAtMs: number },
): Promise<void> {
  const activeOrders = await pool.query<{
    id: string;
    status: OrderStatus;
    delivery_lat: number;
    delivery_lng: number;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.id, o.status, o.delivery_lat, o.delivery_lng,
            r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')`,
    [event.riderId],
  );

  if (activeOrders.rows.length === 0) {
    return;
  }

  const pipeline = redis.pipeline();
  const updatedAtIso = new Date(event.updatedAtMs).toISOString();

  for (const row of activeOrders.rows) {
    const etaSeconds = computeOrderEtaSeconds({
      status: row.status,
      restaurantLat: Number(row.rest_lat),
      restaurantLng: Number(row.rest_lng),
      deliveryLat: Number(row.delivery_lat),
      deliveryLng: Number(row.delivery_lng),
      riderLat: event.lat,
      riderLng: event.lng,
      hasRider: true,
    });

    const payload: TrackingEventPayload = {
      type: 'location',
      order_id: row.id,
      status: row.status,
      rider_id: event.riderId,
      rider_location: { lat: event.lat, lng: event.lng },
      eta_seconds: etaSeconds,
      updated_at: updatedAtIso,
    };
    pipeline.publish(orderTrackChannel(row.id), JSON.stringify(payload));
  }

  await pipeline.exec();
}
