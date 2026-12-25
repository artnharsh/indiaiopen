CREATE INDEX IF NOT EXISTS idx_orders_restaurant_batching
  ON orders (restaurant_id, rider_id)
  WHERE rider_id IS NOT NULL AND status IN ('ACCEPTED', 'READY');

CREATE INDEX IF NOT EXISTS idx_orders_ready_assigned
  ON orders (assigned_at)
  WHERE status = 'READY' AND rider_id IS NOT NULL;

DROP FUNCTION IF EXISTS fast_dispatch_offer(UUID, UUID[], DOUBLE PRECISION[], INTEGER);

CREATE FUNCTION fast_dispatch_offer(
  p_order_id UUID,
  p_candidate_ids UUID[],
  p_candidate_distances DOUBLE PRECISION[],
  p_timeout_seconds INTEGER
)
RETURNS TABLE (
  outcome TEXT,
  offer_id UUID,
  rider_id UUID,
  expires_at_ms BIGINT,
  batched BOOLEAN
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_status TEXT;
  v_rider_id UUID;
  v_restaurant_id UUID;
  v_tried UUID[];
  v_skip UUID[] := ARRAY[]::uuid[];
  v_attempt INTEGER;
  v_sel_rider UUID;
  v_sel_dist DOUBLE PRECISION;
  v_is_batched BOOLEAN := false;
  v_live_active INTEGER;
  v_live_cap INTEGER;
  v_live_pending INTEGER;
  v_offer_id UUID;
  v_expires_at TIMESTAMPTZ;
BEGIN
  SELECT o.status, o.rider_id, o.restaurant_id
  INTO v_status, v_rider_id, v_restaurant_id
  FROM orders o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF NOT FOUND OR v_status <> 'READY' OR v_rider_id IS NOT NULL THEN
    outcome := 'SKIPPED';
    RETURN NEXT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM dispatch_offers doff
    WHERE doff.order_id = p_order_id
      AND doff.status = 'PENDING'
      AND doff.expires_at > NOW()
  ) THEN
    outcome := 'SKIPPED';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT
    COALESCE(ARRAY_AGG(DISTINCT doff.rider_id), ARRAY[]::uuid[]),
    COUNT(*)::int + 1
  INTO v_tried, v_attempt
  FROM dispatch_offers doff
  WHERE doff.order_id = p_order_id;

  LOOP
    v_sel_rider := NULL;
    v_sel_dist := NULL;
    v_is_batched := false;

    WITH pending_counts AS (
      SELECT doff.rider_id, COUNT(*)::int AS cnt
      FROM dispatch_offers doff
      WHERE doff.status = 'PENDING'
        AND doff.rider_id = ANY(p_candidate_ids)
        AND doff.expires_at > NOW()
      GROUP BY doff.rider_id
    ),
    batched_riders AS (
      SELECT DISTINCT o2.rider_id
      FROM orders o2
      WHERE o2.restaurant_id = v_restaurant_id
        AND o2.rider_id = ANY(p_candidate_ids)
        AND o2.status IN ('ACCEPTED', 'READY')
    )
    SELECT r.id, cand.distance_km, (br.rider_id IS NOT NULL)
    INTO v_sel_rider, v_sel_dist, v_is_batched
    FROM UNNEST(p_candidate_ids, p_candidate_distances) WITH ORDINALITY AS cand(id, distance_km, dist_rank)
    JOIN riders r ON r.id = cand.id
    LEFT JOIN pending_counts p ON p.rider_id = r.id
    LEFT JOIN batched_riders br ON br.rider_id = r.id
    WHERE NOT (r.id = ANY(v_skip))
      AND r.active_orders < r.capacity
      AND (r.active_orders + COALESCE(p.cnt, 0)) < r.capacity
    ORDER BY
      (r.id = ANY(v_tried)) ASC,
      (br.rider_id IS NULL) ASC,
      cand.dist_rank ASC
    LIMIT 1
    FOR UPDATE OF r SKIP LOCKED;

    IF v_sel_rider IS NULL THEN
      outcome := 'NO_RIDER_AVAILABLE';
      RETURN NEXT;
      RETURN;
    END IF;

    SELECT
      r.active_orders,
      r.capacity,
      (
        SELECT COUNT(*)::int
        FROM dispatch_offers doff
        WHERE doff.rider_id = v_sel_rider
          AND doff.status = 'PENDING'
          AND doff.expires_at > NOW()
      )
    INTO v_live_active, v_live_cap, v_live_pending
    FROM riders r
    WHERE r.id = v_sel_rider;

    IF (v_live_active + v_live_pending) < v_live_cap THEN
      EXIT;
    END IF;

    v_skip := array_append(v_skip, v_sel_rider);
  END LOOP;

  INSERT INTO dispatch_offers (order_id, rider_id, status, attempt_number, expires_at)
  VALUES (
    p_order_id,
    v_sel_rider,
    'PENDING',
    v_attempt,
    NOW() + make_interval(secs => p_timeout_seconds)
  )
  ON CONFLICT (order_id, rider_id) WHERE status = 'PENDING' DO NOTHING
  RETURNING id, expires_at INTO v_offer_id, v_expires_at;

  IF v_offer_id IS NULL THEN
    outcome := 'NO_RIDER_AVAILABLE';
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO order_events (order_id, event_type, metadata)
  VALUES (
    p_order_id,
    'DISPATCH_OFFERED',
    jsonb_build_object(
      'offer_id', v_offer_id,
      'rider_id', v_sel_rider,
      'attempt_number', v_attempt,
      'distance_km', v_sel_dist,
      'batched', COALESCE(v_is_batched, false)
    )
  );

  outcome := 'OFFERED';
  offer_id := v_offer_id;
  rider_id := v_sel_rider;
  expires_at_ms := FLOOR(EXTRACT(EPOCH FROM v_expires_at) * 1000)::bigint;
  batched := COALESCE(v_is_batched, false);
  RETURN NEXT;
END;
$$;
