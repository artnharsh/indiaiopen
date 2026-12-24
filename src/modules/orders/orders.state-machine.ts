import type { AuthActor, Role } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  delivery_lat: number;
  delivery_lng: number;
  items: unknown[];
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  created_at: string;
  updated_at: string;
}

const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const TRANSITION_ROLES: Record<string, readonly Role[]> = {
  'PLACED->ACCEPTED': ['restaurant', 'admin'],
  'PLACED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED->READY': ['restaurant', 'admin'],
  'ACCEPTED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'READY->PICKED_UP': ['rider', 'admin'],
  'READY->CANCELLED': ['restaurant', 'admin'],
  'PICKED_UP->DELIVERED': ['rider', 'admin'],
};

export function assertOrderOwnership(actor: AuthActor, order: OrderRecord): void {
  if (actor.role === 'admin') {
    return;
  }
  if (actor.role === 'customer' && order.customer_id === actor.id) {
    return;
  }
  if (actor.role === 'restaurant' && order.restaurant_id === actor.id) {
    return;
  }
  if (actor.role === 'rider' && order.rider_id === actor.id) {
    return;
  }
  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

export function validateStatusTransition(
  order: OrderRecord,
  nextStatus: OrderStatus,
  actor: AuthActor,
): 'NOOP_IDEMPOTENT' | 'TRANSITION' {
  if (order.status === nextStatus) {
    if (
      order.status === 'ACCEPTED' &&
      order.payment_status === 'SUCCEEDED' &&
      (actor.role === 'restaurant' || actor.role === 'admin')
    ) {
      assertOrderOwnership(actor, order);
      return 'NOOP_IDEMPOTENT';
    }
    throw new AppError(409, 'INVALID_STATE_TRANSITION', `Order is already in status ${nextStatus}`);
  }

  const allowedNext = ALLOWED_TRANSITIONS[order.status];
  if (!allowedNext.includes(nextStatus)) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Cannot transition order from ${order.status} to ${nextStatus}`,
      { from: order.status, to: nextStatus },
    );
  }

  const transitionKey = `${order.status}->${nextStatus}`;
  const allowedRoles = TRANSITION_ROLES[transitionKey] ?? [];
  if (!allowedRoles.includes(actor.role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role ${actor.role} cannot transition order from ${order.status} to ${nextStatus}`,
    );
  }

  assertOrderOwnership(actor, order);

  if (nextStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
    throw new AppError(409, 'PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds');
  }

  if (nextStatus === 'PICKED_UP' && !order.rider_id) {
    throw new AppError(
      409,
      'RIDER_NOT_ASSIGNED',
      'Order cannot be picked up before a rider is assigned',
    );
  }

  return 'TRANSITION';
}
