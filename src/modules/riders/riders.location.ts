import type { Redis } from 'ioredis';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_LAST_SEEN_KEY = 'riders:last_seen';

export function riderPosKey(riderId: string): string {
  return `rider:pos:${riderId}`;
}

export interface RiderLocationUpdate {
  riderId: string;
  lat: number;
  lng: number;
  nowMs?: number;
}

export interface RiderLocationHooks {
  onRiderLocationUpdated?: (event: {
    riderId: string;
    lat: number;
    lng: number;
    updatedAtMs: number;
  }) => Promise<void>;
}

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
  lastSeenMs: number;
}

export interface RiderLocationSnapshot {
  rider_id: string;
  lat: number;
  lng: number;
  online: boolean;
  updated_at: string;
}

export async function recordRiderLocation(
  redis: Redis,
  input: RiderLocationUpdate,
  offlineSeconds: number,
  hooks: RiderLocationHooks = {},
): Promise<RiderLocationSnapshot> {
  const nowMs = input.nowMs ?? Date.now();
  const posKey = riderPosKey(input.riderId);

  const pipeline = redis.pipeline();
  pipeline.geoadd(RIDERS_GEO_KEY, input.lng, input.lat, input.riderId);
  pipeline.zadd(RIDERS_LAST_SEEN_KEY, nowMs, input.riderId);
  pipeline.hset(posKey, {
    lat: String(input.lat),
    lng: String(input.lng),
    updated_at: String(nowMs),
  });
  pipeline.expire(posKey, offlineSeconds * 2);
  await pipeline.exec();

  if (hooks.onRiderLocationUpdated) {
    await hooks.onRiderLocationUpdated({
      riderId: input.riderId,
      lat: input.lat,
      lng: input.lng,
      updatedAtMs: nowMs,
    });
  }

  return {
    rider_id: input.riderId,
    lat: input.lat,
    lng: input.lng,
    online: true,
    updated_at: new Date(nowMs).toISOString(),
  };
}

export async function getRiderLocation(
  redis: Redis,
  riderId: string,
  offlineSeconds: number,
  nowMs: number = Date.now(),
): Promise<RiderLocationSnapshot | null> {
  const [scoreStr, pos] = await Promise.all([
    redis.zscore(RIDERS_LAST_SEEN_KEY, riderId),
    redis.hgetall(riderPosKey(riderId)),
  ]);

  if (!pos.lat || !pos.lng || !pos.updated_at) {
    return null;
  }

  const lastSeenMs = scoreStr ? Number(scoreStr) : Number(pos.updated_at);
  const online = nowMs - lastSeenMs < offlineSeconds * 1000;

  return {
    rider_id: riderId,
    lat: Number(pos.lat),
    lng: Number(pos.lng),
    online,
    updated_at: new Date(lastSeenMs).toISOString(),
  };
}

export async function pruneOfflineRiders(
  redis: Redis,
  offlineSeconds: number,
  nowMs: number = Date.now(),
): Promise<number> {
  const cutoffMs = nowMs - offlineSeconds * 1000;
  const staleIds = await redis.zrangebyscore(RIDERS_LAST_SEEN_KEY, '-inf', `(${cutoffMs}`);
  if (staleIds.length === 0) {
    return 0;
  }

  const pipeline = redis.pipeline();
  pipeline.zrem(RIDERS_GEO_KEY, ...staleIds);
  pipeline.zrem(RIDERS_LAST_SEEN_KEY, ...staleIds);
  await pipeline.exec();
  return staleIds.length;
}

export function riderIdleKey(riderId: string): string {
  return `rider:idle:${riderId}`;
}

export function riderActiveOrdersKey(riderId: string): string {
  return `rider:active_orders:${riderId}`;
}

export function riderCacheVerKey(riderId: string): string {
  return `rider:cache_ver:${riderId}`;
}

const FIND_NEARBY_ONLINE_RIDERS_LUA = `
local raw = redis.call('GEOSEARCH', KEYS[1], 'FROMLONLAT', ARGV[1], ARGV[2], 'BYRADIUS', ARGV[3], 'km', 'ASC', 'WITHDIST', 'WITHCOORD', 'COUNT', ARGV[4])
if #raw == 0 then
  return {}
end
local cutoff = tonumber(ARGV[5])
local out = {}
local stale = {}
for i = 1, #raw do
  local entry = raw[i]
  local id = entry[1]
  local dist = entry[2]
  local coord = entry[3]
  local score = redis.call('ZSCORE', KEYS[2], id)
  local seen = score and tonumber(score) or nil
  if not seen or seen <= cutoff then
    stale[#stale + 1] = id
  else
    out[#out + 1] = id
    out[#out + 1] = dist
    out[#out + 1] = coord[1]
    out[#out + 1] = coord[2]
    out[#out + 1] = tostring(seen)
  end
end
if #stale > 0 then
  for i = 1, #stale, 500 do
    local chunkEnd = math.min(i + 499, #stale)
    redis.call('ZREM', KEYS[1], unpack(stale, i, chunkEnd))
    redis.call('ZREM', KEYS[2], unpack(stale, i, chunkEnd))
  end
end
return out
`;

export async function findNearbyOnlineRiders(
  redis: Redis,
  params: {
    lat: number;
    lng: number;
    radiusKm: number;
    offlineSeconds: number;
    limit?: number;
    nowMs?: number;
  },
): Promise<NearbyRider[]> {
  const nowMs = params.nowMs ?? Date.now();
  const limit = params.limit ?? 2000;
  const cutoffMs = nowMs - params.offlineSeconds * 1000;

  if (typeof redis.eval === 'function') {
    const flat = (await redis.eval(
      FIND_NEARBY_ONLINE_RIDERS_LUA,
      2,
      RIDERS_GEO_KEY,
      RIDERS_LAST_SEEN_KEY,
      String(params.lng),
      String(params.lat),
      String(params.radiusKm),
      String(limit),
      String(cutoffMs),
    )) as string[];

    const onlineRiders: NearbyRider[] = [];
    for (let i = 0; i + 4 < flat.length; i += 5) {
      onlineRiders.push({
        riderId: flat[i]!,
        distanceKm: Number(flat[i + 1]),
        lng: Number(flat[i + 2]),
        lat: Number(flat[i + 3]),
        lastSeenMs: Number(flat[i + 4]),
      });
    }
    return onlineRiders;
  }

  const rawResults = (await redis.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    params.lng,
    params.lat,
    'BYRADIUS',
    params.radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'WITHCOORD',
    'COUNT',
    limit,
  )) as Array<[string, string, [string, string]]>;

  if (rawResults.length === 0) {
    return [];
  }

  const candidateIds = rawResults.map(([id]) => id);
  const scores = await redis.zmscore(RIDERS_LAST_SEEN_KEY, ...candidateIds);

  const onlineRiders: NearbyRider[] = [];
  const staleIds: string[] = [];

  for (let i = 0; i < rawResults.length; i++) {
    const entry = rawResults[i]!;
    const riderId = entry[0];
    const distanceKm = Number(entry[1]);
    const [lngStr, latStr] = entry[2];
    const lastSeenRaw = scores[i];

    if (!lastSeenRaw || Number(lastSeenRaw) <= cutoffMs) {
      staleIds.push(riderId);
      continue;
    }

    onlineRiders.push({
      riderId,
      distanceKm,
      lat: Number(latStr),
      lng: Number(lngStr),
      lastSeenMs: Number(lastSeenRaw),
    });
  }

  if (staleIds.length > 0) {
    const pipeline = redis.pipeline();
    pipeline.zrem(RIDERS_GEO_KEY, ...staleIds);
    pipeline.zrem(RIDERS_LAST_SEEN_KEY, ...staleIds);
    await pipeline.exec();
  }

  return onlineRiders;
}
