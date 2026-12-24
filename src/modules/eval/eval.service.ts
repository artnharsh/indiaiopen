import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { Env } from '../../config/env.js';
import { withTransaction } from '../../shared/db/pool.js';
import { signActorToken } from '../../shared/auth/jwt.js';
import { riderIdleKey } from '../riders/riders.location.js';

export interface CreateEvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: {
    lat: number;
    lng: number;
  };
  rider_capacity: number;
}

export interface EvalActorsResult {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

export async function seedEvalActors(
  pool: Pool,
  env: Env,
  input: CreateEvalActorsInput,
  redis?: Redis,
): Promise<EvalActorsResult> {
  const riderIds = Array.from({ length: input.riders }, () => randomUUID());
  const restaurantIds = Array.from({ length: input.restaurants }, () => randomUUID());
  const customerIds = Array.from({ length: input.customers }, () => randomUUID());

  await withTransaction(pool, async (client) => {
    const allUsers: Array<{ id: string; role: string; name: string }> = [
      ...riderIds.map((id, i) => ({ id, role: 'rider', name: `eval-rider-${i + 1}` })),
      ...restaurantIds.map((id, i) => ({
        id,
        role: 'restaurant',
        name: `eval-restaurant-${i + 1}`,
      })),
      ...customerIds.map((id, i) => ({ id, role: 'customer', name: `eval-customer-${i + 1}` })),
    ];

    if (allUsers.length > 0) {
      await client.query(
        `INSERT INTO users (id, role, name)
         SELECT * FROM UNNEST($1::uuid[], $2::text[], $3::text[])`,
        [allUsers.map((u) => u.id), allUsers.map((u) => u.role), allUsers.map((u) => u.name)],
      );
    }

    if (restaurantIds.length > 0) {
      const lats = restaurantIds.map((_, i) => input.near.lat + (i % 5) * 0.0001);
      const lngs = restaurantIds.map((_, i) => input.near.lng + Math.floor(i / 5) * 0.0001);
      await client.query(
        `INSERT INTO restaurants (id, lat, lng)
         SELECT * FROM UNNEST($1::uuid[], $2::double precision[], $3::double precision[])`,
        [restaurantIds, lats, lngs],
      );
    }

    if (riderIds.length > 0) {
      const capacities = riderIds.map(() => input.rider_capacity);
      await client.query(
        `INSERT INTO riders (id, capacity)
         SELECT * FROM UNNEST($1::uuid[], $2::integer[])`,
        [riderIds, capacities],
      );
    }
  });

  if (redis && riderIds.length > 0 && typeof redis.pipeline === 'function') {
    const pipeline = redis.pipeline();
    for (const id of riderIds) {
      pipeline.set(riderIdleKey(id), '1', 'EX', 60);
    }
    await pipeline.exec().catch(() => {});
  }

  return {
    riders: riderIds.map((id) => ({
      id,
      token: signActorToken({ id, role: 'rider' }, env),
      capacity: input.rider_capacity,
    })),
    restaurants: restaurantIds.map((id) => ({
      id,
      token: signActorToken({ id, role: 'restaurant' }, env),
    })),
    customers: customerIds.map((id) => ({
      id,
      token: signActorToken({ id, role: 'customer' }, env),
    })),
  };
}
