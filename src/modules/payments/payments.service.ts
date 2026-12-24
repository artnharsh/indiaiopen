import type { Pool } from 'pg';
import { withTransaction } from '../../shared/db/pool.js';
import { AppError } from '../../shared/errors/app-error.js';
import { mapOrderRow, recordOrderEvent, type OrderServiceHooks } from '../orders/orders.service.js';
import type { OrderRecord, OrderStatus } from '../orders/orders.state-machine.js';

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
  const { result, updatedOrder } = await withTransaction(pool, async (client) => {
    const orderRes = await client.query<Parameters<typeof mapOrderRow>[0]>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [payload.data.order_id],
    );
    const orderRow = orderRes.rows[0];
    if (!orderRow) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order referenced by webhook was not found');
    }

    const currentOrder = mapOrderRow(orderRow);

    if (
      payload.type === 'payment.succeeded' &&
      Math.abs(Number(payload.data.amount) - Number(currentOrder.total)) > 0.01
    ) {
      throw new AppError(
        400,
        'PAYMENT_AMOUNT_MISMATCH',
        `Payment amount ${payload.data.amount} does not match order total ${currentOrder.total}`,
        { expected: currentOrder.total, received: payload.data.amount },
      );
    }

    const insertEvent = await client.query<{ event_id: string }>(
      `INSERT INTO payment_events (event_id, order_id, event_type, amount, signature_timestamp)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [payload.id, payload.data.order_id, payload.type, payload.data.amount, signatureTimestamp],
    );

    if (!insertEvent.rowCount) {
      return {
        result: {
          received: true as const,
          duplicate: true,
          event_id: payload.id,
          order_id: currentOrder.id,
          order_status: currentOrder.status,
          payment_status: currentOrder.payment_status,
        },
        updatedOrder: null as OrderRecord | null,
      };
    }

    if (payload.type === 'payment.succeeded') {
      const nextStatus: OrderStatus =
        currentOrder.status === 'PLACED' ? 'ACCEPTED' : currentOrder.status;

      const updatedRes = await client.query<Parameters<typeof mapOrderRow>[0]>(
        `UPDATE orders
         SET payment_status = 'SUCCEEDED',
             status = $1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [nextStatus, currentOrder.id],
      );

      const updated = mapOrderRow(updatedRes.rows[0]!);
      await recordOrderEvent(client, updated.id, 'PAYMENT_SUCCEEDED', {
        event_id: payload.id,
        amount: payload.data.amount,
      });
      if (currentOrder.status === 'PLACED' && nextStatus === 'ACCEPTED') {
        await recordOrderEvent(client, updated.id, 'ORDER_ACCEPTED', {
          source: 'payment_webhook',
          event_id: payload.id,
        });
      }

      return {
        result: {
          received: true as const,
          duplicate: false,
          event_id: payload.id,
          order_id: updated.id,
          order_status: updated.status,
          payment_status: updated.payment_status,
        },
        updatedOrder: updated,
      };
    }

    if (payload.type === 'payment.failed' && currentOrder.payment_status === 'PENDING') {
      const updatedRes = await client.query<Parameters<typeof mapOrderRow>[0]>(
        `UPDATE orders
         SET payment_status = 'FAILED',
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [currentOrder.id],
      );
      const updated = mapOrderRow(updatedRes.rows[0]!);
      await recordOrderEvent(client, updated.id, 'PAYMENT_FAILED', {
        event_id: payload.id,
        amount: payload.data.amount,
      });
      return {
        result: {
          received: true as const,
          duplicate: false,
          event_id: payload.id,
          order_id: updated.id,
          order_status: updated.status,
          payment_status: updated.payment_status,
        },
        updatedOrder: updated,
      };
    }

    return {
      result: {
        received: true as const,
        duplicate: false,
        event_id: payload.id,
        order_id: currentOrder.id,
        order_status: currentOrder.status,
        payment_status: currentOrder.payment_status,
      },
      updatedOrder: null as OrderRecord | null,
    };
  });

  if (updatedOrder && hooks.onOrderStatusChanged) {
    await hooks.onOrderStatusChanged(updatedOrder);
  }

  return result;
}
