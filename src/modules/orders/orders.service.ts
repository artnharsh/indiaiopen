import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { AuthActor } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import {
  assertOrderOwnership,
  validateStatusTransition,
  type OrderRecord,
  type OrderStatus,
} from './orders.state-machine.js';

export interface OrderItemInput {
  name?: string;
  menu_item_id?: string;
  quantity?: number;
  qty?: number;
  price?: number;
  unit_price?: number;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items?: OrderItemInput[];
  total?: number;
  delivery?: { lat: number; lng: number };
  dropoff?: { lat: number; lng: number };
  delivery_lat?: number;
  delivery_lng?: number;
}

export interface OrderServiceHooks {
  onOrderReady?: (
    orderId: string,
    restaurantCoords?: { lat: number; lng: number },
  ) => Promise<void>;
  onOrderStatusChanged?: (
    order: OrderRecord,
    cancelledOffers?: Array<{ offer_id: string; rider_id: string }>,
  ) => Promise<void>;
}

interface RawOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  total: string | number;
  delivery_lat: number;
  delivery_lng: number;
  items: unknown[];
  ready_at: Date | string | null;
  assigned_at: Date | string | null;
  picked_up_at: Date | string | null;
  delivered_at: Date | string | null;
  cancelled_at: Date | string | null;
  cancellation_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIso(val: Date | string | null): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

export function mapOrderRow(row: RawOrderRow): OrderRecord {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total),
    delivery_lat: Number(row.delivery_lat),
    delivery_lng: Number(row.delivery_lng),
    items: Array.isArray(row.items) ? row.items : [],
    ready_at: toIso(row.ready_at),
    assigned_at: toIso(row.assigned_at),
    picked_up_at: toIso(row.picked_up_at),
    delivered_at: toIso(row.delivered_at),
    cancelled_at: toIso(row.cancelled_at),
    cancellation_reason: row.cancellation_reason,
    created_at: toIso(row.created_at) ?? new Date().toISOString(),
    updated_at: toIso(row.updated_at) ?? new Date().toISOString(),
  };
}

function computeTotal(input: CreateOrderInput): number {
  if (typeof input.total === 'number') {
    return Number(input.total.toFixed(2));
  }
  if (input.items && input.items.length > 0) {
    const sum = input.items.reduce((acc, item) => {
      const qty = item.quantity ?? item.qty ?? 1;
      const price = item.price ?? item.unit_price ?? 0;
      return acc + qty * price;
    }, 0);
    if (sum > 0) {
      return Number(sum.toFixed(2));
    }
  }
  throw new AppError(
    400,
    'INVALID_ORDER_TOTAL',
    'Order total or priced items must be provided and positive',
  );
}

function hashOrderPayload(input: CreateOrderInput): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export async function recordOrderEvent(
  client: PoolClient,
  orderId: string,
  eventType: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await client.query(
    `INSERT INTO order_events (order_id, event_type, metadata) VALUES ($1, $2, $3::jsonb)`,
    [orderId, eventType, JSON.stringify(metadata)],
  );
}

export async function createOrderIdempotent(
  pool: Pool,
  actor: AuthActor,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ statusCode: 200 | 201; order: OrderRecord; replayed: boolean }> {
  const requestHash = hashOrderPayload(input);
  const total = computeTotal(input);
  const explicitDeliveryLat =
    input.delivery?.lat ?? input.dropoff?.lat ?? input.delivery_lat ?? null;
  const explicitDeliveryLng =
    input.delivery?.lng ?? input.dropoff?.lng ?? input.delivery_lng ?? null;

  const res = await pool.query<{
    outcome: 'CREATED' | 'REPLAYED' | 'CONFLICT' | 'RESTAURANT_NOT_FOUND';
    response_status: number;
    order_json: RawOrderRow | null;
  }>(
    `SELECT outcome, response_status, order_json
     FROM fast_create_order_idempotent(
       $1::uuid,
       $2::text,
       $3::text,
       $4::uuid,
       $5::numeric,
       $6::double precision,
       $7::double precision,
       $8::jsonb
     )`,
    [
      actor.id,
      idempotencyKey,
      requestHash,
      input.restaurant_id,
      total,
      explicitDeliveryLat,
      explicitDeliveryLng,
      JSON.stringify(input.items ?? []),
    ],
  );

  const row = res.rows[0];
  if (!row || row.outcome === 'RESTAURANT_NOT_FOUND') {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  }
  if (row.outcome === 'CONFLICT') {
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'Idempotency-Key was already used with a different request payload',
    );
  }
  if (!row.order_json) {
    throw new AppError(500, 'ORDER_CREATE_FAILED', 'Order creation returned empty payload');
  }

  return {
    statusCode: row.response_status === 200 ? 200 : 201,
    order: mapOrderRow(row.order_json),
    replayed: row.outcome === 'REPLAYED',
  };
}

export async function getOrderById(
  pool: Pool,
  orderId: string,
  actor: AuthActor,
): Promise<OrderRecord> {
  const res = await pool.query<RawOrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  const order = mapOrderRow(row);
  assertOrderOwnership(actor, order);
  return order;
}

export async function transitionOrderStatus(
  pool: Pool,
  orderId: string,
  nextStatus: OrderStatus,
  actor: AuthActor,
  reason?: string,
  hooks: OrderServiceHooks = {},
): Promise<OrderRecord> {
  const res = await pool.query<{
    before_row: RawOrderRow;
    after_row: RawOrderRow | null;
    rest_coords: { lat: number; lng: number } | null;
    cancelled_offers: Array<{ offer_id: string; rider_id: string }> | null;
  }>(
    `WITH cur AS (
       SELECT * FROM orders WHERE id = $1 FOR UPDATE
     ),
     upd AS (
       UPDATE orders o
       SET status = $2,
           updated_at = NOW(),
           ready_at = CASE WHEN $2 = 'READY' THEN NOW() ELSE o.ready_at END,
           picked_up_at = CASE WHEN $2 = 'PICKED_UP' THEN NOW() ELSE o.picked_up_at END,
           delivered_at = CASE WHEN $2 = 'DELIVERED' THEN NOW() ELSE o.delivered_at END,
           cancelled_at = CASE WHEN $2 = 'CANCELLED' THEN NOW() ELSE o.cancelled_at END,
           cancellation_reason = CASE WHEN $2 = 'CANCELLED' THEN $3 ELSE o.cancellation_reason END
       FROM cur
       WHERE o.id = cur.id
         AND (
           ($2 = 'ACCEPTED' AND cur.status = 'PLACED' AND cur.payment_status = 'SUCCEEDED') OR
           ($2 = 'READY' AND cur.status = 'ACCEPTED') OR
           ($2 = 'PICKED_UP' AND cur.status = 'READY' AND cur.rider_id IS NOT NULL) OR
           ($2 = 'DELIVERED' AND cur.status = 'PICKED_UP') OR
           ($2 = 'CANCELLED' AND cur.status IN ('PLACED', 'ACCEPTED', 'READY'))
         )
         AND (
           $4::text = 'admin' OR
           ($2 = 'ACCEPTED' AND $4 = 'restaurant' AND cur.restaurant_id = $5::uuid) OR
           ($2 = 'READY' AND $4 = 'restaurant' AND cur.restaurant_id = $5::uuid) OR
           ($2 = 'PICKED_UP' AND $4 = 'rider' AND cur.rider_id = $5::uuid) OR
           ($2 = 'DELIVERED' AND $4 = 'rider' AND cur.rider_id = $5::uuid) OR
           ($2 = 'CANCELLED' AND (
             ($4 = 'customer' AND cur.customer_id = $5::uuid AND cur.status IN ('PLACED', 'ACCEPTED')) OR
             ($4 = 'restaurant' AND cur.restaurant_id = $5::uuid AND cur.status IN ('PLACED', 'ACCEPTED', 'READY'))
           ))
         )
       RETURNING o.*
     ),
     dec_rider AS (
       UPDATE riders r
       SET active_orders = GREATEST(0, r.active_orders - 1)
       FROM upd
       WHERE ($2 IN ('DELIVERED', 'CANCELLED'))
         AND upd.rider_id IS NOT NULL
         AND r.id = upd.rider_id
     ),
     upd_offers AS (
       UPDATE dispatch_offers
       SET status = 'CANCELLED', responded_at = NOW()
       FROM upd
       WHERE $2 = 'CANCELLED'
         AND dispatch_offers.order_id = upd.id
         AND dispatch_offers.status = 'PENDING'
       RETURNING dispatch_offers.id AS offer_id, dispatch_offers.rider_id
     ),
     rest_coords AS (
       SELECT r.lat, r.lng
       FROM upd
       JOIN restaurants r ON r.id = upd.restaurant_id
       WHERE $2 = 'READY'
     ),
     evt AS (
       INSERT INTO order_events (order_id, event_type, metadata)
       SELECT upd.id, $6, $7::jsonb
       FROM upd
     )
     SELECT
       row_to_json(cur.*) AS before_row,
       row_to_json(upd.*) AS after_row,
       (SELECT json_build_object('lat', rc.lat, 'lng', rc.lng) FROM rest_coords rc LIMIT 1) AS rest_coords,
       COALESCE(
         (SELECT jsonb_agg(jsonb_build_object('offer_id', uo.offer_id, 'rider_id', uo.rider_id)) FROM upd_offers uo),
         '[]'::jsonb
       ) AS cancelled_offers
     FROM cur
     LEFT JOIN upd ON TRUE`,
    [
      orderId,
      nextStatus,
      reason ?? null,
      actor.role,
      actor.id,
      `ORDER_${nextStatus}`,
      JSON.stringify({
        actor_id: actor.id,
        actor_role: actor.role,
        ...(reason ? { reason } : {}),
      }),
    ],
  );

  const row = res.rows[0];
  if (!row?.before_row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  let updatedOrder: OrderRecord;
  if (row.after_row) {
    updatedOrder = mapOrderRow(row.after_row);
  } else {
    const beforeOrder = mapOrderRow(row.before_row);
    const outcome = validateStatusTransition(beforeOrder, nextStatus, actor);
    if (outcome !== 'NOOP_IDEMPOTENT') {
      throw new AppError(409, 'INVALID_STATE_TRANSITION', 'Order transition was not applied');
    }
    updatedOrder = beforeOrder;
  }

  if (updatedOrder.status === 'READY' && hooks.onOrderReady) {
    try {
      await hooks.onOrderReady(updatedOrder.id, row.rest_coords ?? undefined);
    } catch (err) {
      console.error('Failed to enqueue dispatch job for READY order; sweeper will recover:', err);
    }
  }
  if (hooks.onOrderStatusChanged) {
    await hooks
      .onOrderStatusChanged(updatedOrder, row.cancelled_offers ?? undefined)
      .catch((err) => {
        console.error('Failed to publish tracking status change:', err);
      });
  }

  return updatedOrder;
}
