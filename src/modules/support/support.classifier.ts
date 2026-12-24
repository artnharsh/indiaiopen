import type { OrderStatus, PaymentStatus } from '../orders/orders.state-machine.js';

export type DelayReasonCode =
  | 'ON_TIME'
  | 'AWAITING_PAYMENT'
  | 'PAYMENT_FAILED'
  | 'ORDER_CANCELLED'
  | 'KITCHEN_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'DISPATCH_TIMEOUT_CASCADE'
  | 'AWAITING_RIDER_ACCEPTANCE'
  | 'RIDER_OFFLINE_OR_STALE'
  | 'RIDER_TO_RESTAURANT_DELAY'
  | 'TRANSIT_DELAY';

export interface DelayClassificationInput {
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  rider_online: boolean | null;
  created_at: string;
  updated_at: string;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  pending_offers_count: number;
  expired_offers_count: number;
  no_rider_events_count: number;
  nowMs?: number;
}

export interface DelayClassificationResult {
  delay_reason: DelayReasonCode;
  severity: 'none' | 'low' | 'medium' | 'high';
  summary: string;
  evidence: string[];
}

function elapsedSeconds(iso: string | null, nowMs: number): number {
  if (!iso) return 0;
  return Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
}

export function classifyOrderDelay(
  input: DelayClassificationInput,
): DelayClassificationResult {
  const nowMs = input.nowMs ?? Date.now();
  const evidence: string[] = [];

  if (input.status === 'CANCELLED') {
    return {
      delay_reason: 'ORDER_CANCELLED',
      severity: 'none',
      summary: 'Order was cancelled.',
      evidence: ['Order status is CANCELLED'],
    };
  }

  if (input.status === 'DELIVERED') {
    return {
      delay_reason: 'ON_TIME',
      severity: 'none',
      summary: 'Order has already been delivered.',
      evidence: ['Order status is DELIVERED'],
    };
  }

  if (input.payment_status === 'FAILED') {
    return {
      delay_reason: 'PAYMENT_FAILED',
      severity: 'high',
      summary: 'Payment failed for this order.',
      evidence: ['payment_status is FAILED'],
    };
  }

  if (input.status === 'PLACED' && input.payment_status !== 'SUCCEEDED') {
    const waitSec = elapsedSeconds(input.created_at, nowMs);
    return {
      delay_reason: 'AWAITING_PAYMENT',
      severity: waitSec > 180 ? 'medium' : 'low',
      summary: `Order is awaiting payment confirmation (${waitSec}s since placement).`,
      evidence: [`status=PLACED`, `payment_status=${input.payment_status}`, `elapsed=${waitSec}s`],
    };
  }

  if (input.status === 'ACCEPTED') {
    const prepSec = elapsedSeconds(input.updated_at, nowMs);
    if (prepSec > 900) {
      return {
        delay_reason: 'KITCHEN_DELAY',
        severity: prepSec > 1800 ? 'high' : 'medium',
        summary: `Restaurant preparation has taken ${Math.round(prepSec / 60)} minutes since acceptance.`,
        evidence: [`status=ACCEPTED`, `prep_elapsed=${prepSec}s`],
      };
    }
    return {
      delay_reason: 'ON_TIME',
      severity: 'none',
      summary: `Restaurant is preparing the order (${Math.round(prepSec / 60)} min elapsed).`,
      evidence: [`status=ACCEPTED`, `prep_elapsed=${prepSec}s`],
    };
  }

  if (input.status === 'READY' && !input.rider_id) {
    const readySec = elapsedSeconds(input.ready_at ?? input.updated_at, nowMs);
    if (input.expired_offers_count > 0) {
      evidence.push(`expired_offers=${input.expired_offers_count}`);
      evidence.push(`ready_elapsed=${readySec}s`);
      return {
        delay_reason: 'DISPATCH_TIMEOUT_CASCADE',
        severity: input.expired_offers_count >= 2 || readySec > 120 ? 'high' : 'medium',
        summary: `Order is READY; ${input.expired_offers_count} rider offer(s) timed out and dispatch is cascading to the next nearest rider.`,
        evidence,
      };
    }

    if (input.no_rider_events_count > 0 || (input.pending_offers_count === 0 && readySec > 15)) {
      return {
        delay_reason: 'NO_RIDER_AVAILABLE',
        severity: readySec > 120 ? 'high' : 'medium',
        summary: 'Order is READY, but no available online rider with capacity is nearby yet.',
        evidence: [
          `no_rider_events=${input.no_rider_events_count}`,
          `pending_offers=${input.pending_offers_count}`,
          `ready_elapsed=${readySec}s`,
        ],
      };
    }

    return {
      delay_reason: 'AWAITING_RIDER_ACCEPTANCE',
      severity: readySec > 45 ? 'low' : 'none',
      summary: 'Order is READY and an active offer is awaiting rider acceptance.',
      evidence: [`pending_offers=${input.pending_offers_count}`, `ready_elapsed=${readySec}s`],
    };
  }

  if (input.rider_id && input.rider_online === false) {
    return {
      delay_reason: 'RIDER_OFFLINE_OR_STALE',
      severity: 'high',
      summary: 'Assigned rider GPS signal is stale (>60s without ping).',
      evidence: [`rider_id=${input.rider_id}`, 'rider_online=false'],
    };
  }

  if (input.status === 'READY' && input.rider_id) {
    const pickupWaitSec = elapsedSeconds(input.assigned_at ?? input.updated_at, nowMs);
    if (pickupWaitSec > 600) {
      return {
        delay_reason: 'RIDER_TO_RESTAURANT_DELAY',
        severity: 'medium',
        summary: `Rider was assigned ${Math.round(pickupWaitSec / 60)} min ago and is en route to pick up the order.`,
        evidence: [`rider_id=${input.rider_id}`, `since_assigned=${pickupWaitSec}s`],
      };
    }
    return {
      delay_reason: 'ON_TIME',
      severity: 'none',
      summary: 'Rider is assigned and heading to the restaurant for pickup.',
      evidence: [`rider_id=${input.rider_id}`, `since_assigned=${pickupWaitSec}s`],
    };
  }

  if (input.status === 'PICKED_UP') {
    const transitSec = elapsedSeconds(input.picked_up_at ?? input.updated_at, nowMs);
    if (transitSec > 1500) {
      return {
        delay_reason: 'TRANSIT_DELAY',
        severity: 'medium',
        summary: `Order has been in transit for ${Math.round(transitSec / 60)} minutes.`,
        evidence: [`status=PICKED_UP`, `in_transit=${transitSec}s`],
      };
    }
    return {
      delay_reason: 'ON_TIME',
      severity: 'none',
      summary: `Order was picked up and is on the way (${Math.round(transitSec / 60)} min in transit).`,
      evidence: [`status=PICKED_UP`, `in_transit=${transitSec}s`],
    };
  }

  return {
    delay_reason: 'ON_TIME',
    severity: 'none',
    summary: `Order status is ${input.status}.`,
    evidence: [`status=${input.status}`],
  };
}
