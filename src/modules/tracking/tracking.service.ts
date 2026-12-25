import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { AuthActor } from '../../shared/auth/jwt.js';
import { AppError } from '../../shared/errors/app-error.js';
import { assertOrderOwnership, type OrderStatus } from '../orders/orders.state-machine.js';
import {
  getRiderLocation,
  riderActiveOrdersKey,
  riderCacheVerKey,
  riderIdleKey,
} from '../riders/riders.location.js';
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

export type TrackingListener = (message: string) => void;

export interface TrackingHub {
  subscribe(channel: string, listener: TrackingListener): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export function createTrackingHub(redis: Redis): TrackingHub {
  const listenersByChannel = new Map<string, Set<TrackingListener>>();
  const channelSubscribePromises = new Map<string, Promise<void>>();
  let subscriber: Redis | null = null;
  let subscriberInitPromise: Promise<Redis | null> | null = null;

  const ensureSubscriber = async (): Promise<Redis | null> => {
    if (subscriber) return subscriber;
    if (subscriberInitPromise) return subscriberInitPromise;

    if (typeof redis.duplicate !== 'function') {
      return null;
    }

    subscriberInitPromise = (async () => {
      const sub = redis.duplicate({
        enableAutoPipelining: false,
        enableReadyCheck: false,
        lazyConnect: true,
      });
      sub.on('message', (channel, message) => {
        const set = listenersByChannel.get(channel);
        if (!set) return;
        for (const fn of set) {
          fn(message);
        }
      });
      if (typeof sub.connect === 'function' && sub.status === 'wait') {
        await sub.connect();
      }
      subscriber = sub;
      return sub;
    })();

    return subscriberInitPromise;
  };

  return {
    async subscribe(channel: string, listener: TrackingListener): Promise<() => Promise<void>> {
      let set = listenersByChannel.get(channel);
      if (!set) {
        set = new Set();
        listenersByChannel.set(channel, set);
      }
      set.add(listener);

      const sub = await ensureSubscriber();
      if (sub) {
        let subPromise = channelSubscribePromises.get(channel);
        if (!subPromise) {
          subPromise = sub.subscribe(channel).then(() => {});
          channelSubscribePromises.set(channel, subPromise);
        }
        await subPromise;
      }

      let removed = false;
      return async () => {
        if (removed) return;
        removed = true;
        const current = listenersByChannel.get(channel);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          listenersByChannel.delete(channel);
          channelSubscribePromises.delete(channel);
          if (sub) {
            await sub.unsubscribe(channel).catch(() => {});
          }
        }
      };
    },

    async close(): Promise<void> {
      listenersByChannel.clear();
      channelSubscribePromises.clear();
      if (!subscriber && subscriberInitPromise) {
        await subscriberInitPromise.catch(() => {});
      }
      if (subscriber) {
        const sub = subscriber;
        subscriber = null;
        await sub.quit().catch(() => {});
      }
    },
  };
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

interface CachedActiveRiderOrder {
  id: string;
  status: OrderStatus;
  delivery_lat: number;
  delivery_lng: number;
  rest_lat: number;
  rest_lng: number;
}

const SET_IF_VERSION_MATCHES_LUA = `
local cur = redis.call('GET', KEYS[2]) or ''
if cur == ARGV[1] then
  return redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
end
return 0
`;

async function setCacheWithVersionGuard(
  redis: Redis,
  targetKey: string,
  verKey: string,
  expectedVer: string,
  value: string,
  ttlSeconds: number,
): Promise<void> {
  if (typeof redis.eval === 'function') {
    await redis
      .eval(
        SET_IF_VERSION_MATCHES_LUA,
        2,
        targetKey,
        verKey,
        expectedVer,
        value,
        String(ttlSeconds),
      )
      .catch(() => {});
    return;
  }
  if (typeof redis.set === 'function') {
    await redis.set(targetKey, value, 'EX', ttlSeconds).catch(() => {});
  }
}

export async function invalidateRiderTrackingCache(
  redis: Redis | undefined,
  riderId: string | null | undefined,
): Promise<void> {
  if (!redis || !riderId) return;
  const idleKey = riderIdleKey(riderId);
  const activeKey = riderActiveOrdersKey(riderId);
  const verKey = riderCacheVerKey(riderId);

  if (typeof redis.pipeline === 'function') {
    const pipeline = redis.pipeline();
    pipeline.del(idleKey, activeKey);
    pipeline.incr(verKey);
    pipeline.expire(verKey, 120);
    await pipeline.exec().catch(() => {});
    return;
  }

  if (typeof redis.del === 'function') {
    await redis.del(idleKey, activeKey).catch(() => {});
  }
  if (typeof redis.incr === 'function') {
    await redis.incr(verKey).catch(() => {});
  }
  if (typeof redis.expire === 'function') {
    await redis.expire(verKey, 120).catch(() => {});
  }
}

export async function publishTrackingForRiderMovement(
  pool: Pool,
  redis: Redis,
  event: { riderId: string; lat: number; lng: number; updatedAtMs: number },
): Promise<void> {
  const idleKey = riderIdleKey(event.riderId);
  const activeKey = riderActiveOrdersKey(event.riderId);
  const verKey = riderCacheVerKey(event.riderId);
  let rows: CachedActiveRiderOrder[] | null = null;
  let verBefore = '';

  if (typeof redis.mget === 'function') {
    const [isIdle, cachedJson, rawVer] = await redis.mget(idleKey, activeKey, verKey);
    verBefore = rawVer ?? '';
    if (isIdle === '1') {
      return;
    }
    if (cachedJson) {
      try {
        rows = JSON.parse(cachedJson) as CachedActiveRiderOrder[];
      } catch {
        rows = null;
      }
    }
  } else if (typeof redis.get === 'function') {
    const isIdle = await redis.get(idleKey);
    if (isIdle === '1') {
      return;
    }
  }

  if (!rows) {
    const activeOrders = await pool.query<CachedActiveRiderOrder>(
      `SELECT o.id, o.status, o.delivery_lat, o.delivery_lng,
              r.lat AS rest_lat, r.lng AS rest_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')`,
      [event.riderId],
    );
    rows = activeOrders.rows;

    if (rows.length === 0) {
      await setCacheWithVersionGuard(redis, idleKey, verKey, verBefore, '1', 30);
      return;
    }

    await setCacheWithVersionGuard(redis, activeKey, verKey, verBefore, JSON.stringify(rows), 15);
  }

  if (rows.length === 0) {
    return;
  }

  const pipeline = redis.pipeline();
  const updatedAtIso = new Date(event.updatedAtMs).toISOString();

  for (const row of rows) {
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
