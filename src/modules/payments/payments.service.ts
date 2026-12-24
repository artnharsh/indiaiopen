import type { Pool } from 'pg';
import { AppError } from '../../shared/errors/app-error.js';
import { mapOrderRow, type OrderServiceHooks } from '../orders/orders.service.js';
import type { OrderStatus } from '../orders/orders.state-machine.js';

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

export interface ProcessWebhookResult {
  received: true;
  duplicate: boolean;
  event_id: string;
  order_id: string;
  order_status: OrderStatus;
  payment_status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
}

export async function processPaymentWebhook(
  pool: Pool,
  payload: PaymentWebhookPayload,
  signatureTimestamp: number,
  hooks: OrderServiceHooks = {},
): Promise<ProcessWebhookResult> {
  const res = await pool.query<{
    before_row: Parameters<typeof mapOrderRow>[0];
    after_row: Parameters<typeof mapOrderRow>[0] | null;
    inserted_event: boolean;
  }>(
    `WITH target AS (
       SELECT * FROM orders WHERE id = $1::uuid FOR UPDATE
     ),
     valid_target AS (
       SELECT * FROM target
       WHERE ($2::text <> 'payment.succeeded' OR ABS(total - $3::numeric) <= 0.01)
     ),
     ins_evt AS (
       INSERT INTO payment_events (event_id, order_id, event_type, amount, signature_timestamp)
       SELECT $4::text, vt.id, $2::text, $3::numeric, $5::bigint
       FROM valid_target vt
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id
     ),
     upd_order AS (
       UPDATE orders o
       SET payment_status = CASE
             WHEN $2::text = 'payment.succeeded' THEN 'SUCCEEDED'
             WHEN $2::text = 'payment.failed' AND o.payment_status = 'PENDING' THEN 'FAILED'
             ELSE o.payment_status
           END,
           status = CASE
             WHEN $2::text = 'payment.succeeded' AND o.status = 'PLACED' THEN 'ACCEPTED'
             ELSE o.status
           END,
           updated_at = NOW()
       FROM valid_target vt
       WHERE o.id = vt.id
         AND EXISTS (SELECT 1 FROM ins_evt)
         AND ($2::text = 'payment.succeeded' OR ($2::text = 'payment.failed' AND vt.payment_status = 'PENDING'))
       RETURNING o.*
     ),
     ins_order_evts AS (
       INSERT INTO order_events (order_id, event_type, metadata)
       SELECT vt.id, e.event_type, e.metadata
       FROM valid_target vt
       CROSS JOIN LATERAL (
         SELECT 'PAYMENT_SUCCEEDED' AS event_type,
                jsonb_build_object('event_id', $4::text, 'amount', $3::numeric) AS metadata
         WHERE $2::text = 'payment.succeeded'
         UNION ALL
         SELECT 'ORDER_ACCEPTED',
                jsonb_build_object('source', 'payment_webhook', 'event_id', $4::text)
         WHERE $2::text = 'payment.succeeded' AND vt.status = 'PLACED'
         UNION ALL
         SELECT 'PAYMENT_FAILED',
                jsonb_build_object('event_id', $4::text, 'amount', $3::numeric)
         WHERE $2::text = 'payment.failed' AND vt.payment_status = 'PENDING'
       ) e
       WHERE EXISTS (SELECT 1 FROM ins_evt)
     )
     SELECT
       row_to_json(t.*) AS before_row,
       row_to_json(uo.*) AS after_row,
       EXISTS (SELECT 1 FROM ins_evt) AS inserted_event
     FROM target t
     LEFT JOIN upd_order uo ON TRUE`,
    [payload.data.order_id, payload.type, payload.data.amount, payload.id, signatureTimestamp],
  );

  const row = res.rows[0];
  if (!row?.before_row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order referenced by webhook was not found');
  }

  const beforeOrder = mapOrderRow(row.before_row);
  if (
    payload.type === 'payment.succeeded' &&
    Math.abs(Number(payload.data.amount) - Number(beforeOrder.total)) > 0.01
  ) {
    throw new AppError(
      400,
      'PAYMENT_AMOUNT_MISMATCH',
      `Payment amount ${payload.data.amount} does not match order total ${beforeOrder.total}`,
      { expected: beforeOrder.total, received: payload.data.amount },
    );
  }

  const updatedOrder = row.after_row ? mapOrderRow(row.after_row) : null;
  const activeOrder = updatedOrder ?? beforeOrder;

  if (updatedOrder && hooks.onOrderStatusChanged) {
    await hooks.onOrderStatusChanged(updatedOrder).catch((err) => {
      console.error('Failed to publish payment tracking status update:', err);
    });
  }

  return {
    received: true,
    duplicate: !row.inserted_event,
    event_id: payload.id,
    order_id: activeOrder.id,
    order_status: activeOrder.status,
    payment_status: activeOrder.payment_status,
  };
}
