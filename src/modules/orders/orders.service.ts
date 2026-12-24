import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { AuthActor } from '../../shared/auth/jwt.js';
import { withTransaction } from '../../shared/db/pool.js';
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
  onOrderReady?: (orderId: string) => Promise<void>;
  onOrderStatusChanged?: (order: OrderRecord) => Promise<void>;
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

  return withTransaction(pool, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `${actor.id}:${idempotencyKey}`,
    ]);

    const existing = await client.query<{
      request_hash: string;
      response_status: number;
      response_body: OrderRecord;
    }>(
      `SELECT request_hash, response_status, response_body
       FROM idempotency_keys
       WHERE actor_id = $1 AND key = $2`,
      [actor.id, idempotencyKey],
    );

    if (existing.rowCount && existing.rows[0]) {
      const row = existing.rows[0];
      if (row.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload',
        );
      }
      return {
        statusCode: row.response_status === 200 ? 200 : 201,
        order: row.response_body,
        replayed: true,
      };
    }

    const restaurantRes = await client.query<{ id: string; lat: number; lng: number }>(
      `SELECT id, lat, lng FROM restaurants WHERE id = $1`,
      [input.restaurant_id],
    );
    const restaurant = restaurantRes.rows[0];
    if (!restaurant) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }

    const deliveryLat =
      input.delivery?.lat ?? input.dropoff?.lat ?? input.delivery_lat ?? restaurant.lat;
    const deliveryLng =
      input.delivery?.lng ?? input.dropoff?.lng ?? input.delivery_lng ?? restaurant.lng;

    const inserted = await client.query<RawOrderRow>(
      `INSERT INTO orders (
        customer_id, restaurant_id, status, payment_status, total, delivery_lat, delivery_lng, items
      )
      VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4, $5, $6::jsonb)
      RETURNING *`,
      [
        actor.id,
        input.restaurant_id,
        total,
        deliveryLat,
        deliveryLng,
        JSON.stringify(input.items ?? []),
      ],
    );

    const order = mapOrderRow(inserted.rows[0]!);
    await recordOrderEvent(client, order.id, 'ORDER_PLACED', {
      customer_id: actor.id,
      restaurant_id: input.restaurant_id,
      total,
    });

    await client.query(
      `INSERT INTO idempotency_keys (actor_id, key, request_hash, order_id, response_status, response_body)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [actor.id, idempotencyKey, requestHash, order.id, 201, JSON.stringify(order)],
    );

    return {
      statusCode: 201,
      order,
      replayed: false,
    };
  });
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
  const updatedOrder = await withTransaction(pool, async (client) => {
    const res = await client.query<RawOrderRow>(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
      orderId,
    ]);
    const row = res.rows[0];
    if (!row) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const currentOrder = mapOrderRow(row);
    const outcome = validateStatusTransition(currentOrder, nextStatus, actor);
    if (outcome === 'NOOP_IDEMPOTENT') {
      return currentOrder;
    }

    const timestampColumn =
      nextStatus === 'READY'
        ? 'ready_at'
        : nextStatus === 'PICKED_UP'
          ? 'picked_up_at'
          : nextStatus === 'DELIVERED'
            ? 'delivered_at'
            : nextStatus === 'CANCELLED'
              ? 'cancelled_at'
              : null;

    const setTimestampSql = timestampColumn ? `, ${timestampColumn} = NOW()` : '';
    const setReasonSql = nextStatus === 'CANCELLED' ? `, cancellation_reason = $3` : '';
    const params: unknown[] =
      nextStatus === 'CANCELLED' ? [nextStatus, orderId, reason ?? null] : [nextStatus, orderId];

    const updateRes = await client.query<RawOrderRow>(
      `UPDATE orders
       SET status = $1, updated_at = NOW() ${setTimestampSql} ${setReasonSql}
       WHERE id = $2
       RETURNING *`,
      params,
    );

    if ((nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') && currentOrder.rider_id) {
      await client.query(
        `UPDATE riders
         SET active_orders = GREATEST(0, active_orders - 1)
         WHERE id = $1`,
        [currentOrder.rider_id],
      );
    }

    const updated = mapOrderRow(updateRes.rows[0]!);
    await recordOrderEvent(client, updated.id, `ORDER_${nextStatus}`, {
      actor_id: actor.id,
      actor_role: actor.role,
      ...(reason ? { reason } : {}),
    });

    return updated;
  });

  if (updatedOrder.status === 'READY' && hooks.onOrderReady) {
    try {
      await hooks.onOrderReady(updatedOrder.id);
    } catch (err) {
      console.error('Failed to enqueue dispatch job for READY order; sweeper will recover:', err);
    }
  }
  if (hooks.onOrderStatusChanged) {
    await hooks.onOrderStatusChanged(updatedOrder).catch((err) => {
      console.error('Failed to publish tracking status change:', err);
    });
  }

  return updatedOrder;
}
