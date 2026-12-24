CREATE OR REPLACE FUNCTION fast_create_order_idempotent(
  p_actor_id UUID,
  p_key TEXT,
  p_request_hash TEXT,
  p_restaurant_id UUID,
  p_total NUMERIC,
  p_delivery_lat DOUBLE PRECISION,
  p_delivery_lng DOUBLE PRECISION,
  p_items JSONB
)
RETURNS TABLE (
  outcome TEXT,
  response_status INTEGER,
  order_json JSONB
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_existing RECORD;
  v_rest RECORD;
  v_order orders%ROWTYPE;
  v_order_json JSONB;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_actor_id::text || ':' || p_key));

  SELECT k.request_hash, k.response_status, k.response_body
  INTO v_existing
  FROM idempotency_keys k
  WHERE k.actor_id = p_actor_id AND k.key = p_key;

  IF FOUND THEN
    IF v_existing.request_hash <> p_request_hash THEN
      outcome := 'CONFLICT';
      response_status := 409;
      order_json := NULL;
      RETURN NEXT;
      RETURN;
    END IF;
    outcome := 'REPLAYED';
    response_status := COALESCE(v_existing.response_status, 201);
    order_json := v_existing.response_body;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT r.id, r.lat, r.lng INTO v_rest FROM restaurants r WHERE r.id = p_restaurant_id;
  IF NOT FOUND THEN
    outcome := 'RESTAURANT_NOT_FOUND';
    response_status := 404;
    order_json := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO orders (
    customer_id, restaurant_id, status, payment_status, total, delivery_lat, delivery_lng, items
  )
  VALUES (
    p_actor_id,
    v_rest.id,
    'PLACED',
    'PENDING',
    p_total,
    COALESCE(p_delivery_lat, v_rest.lat),
    COALESCE(p_delivery_lng, v_rest.lng),
    COALESCE(p_items, '[]'::jsonb)
  )
  RETURNING * INTO v_order;

  v_order_json := jsonb_build_object(
    'id', v_order.id,
    'customer_id', v_order.customer_id,
    'restaurant_id', v_order.restaurant_id,
    'rider_id', v_order.rider_id,
    'status', v_order.status,
    'payment_status', v_order.payment_status,
    'total', v_order.total::double precision,
    'delivery_lat', v_order.delivery_lat,
    'delivery_lng', v_order.delivery_lng,
    'items', v_order.items,
    'ready_at', NULL,
    'assigned_at', NULL,
    'picked_up_at', NULL,
    'delivered_at', NULL,
    'cancelled_at', NULL,
    'cancellation_reason', NULL,
    'created_at', to_char(v_order.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updated_at', to_char(v_order.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  INSERT INTO order_events (order_id, event_type, metadata)
  VALUES (
    v_order.id,
    'ORDER_PLACED',
    jsonb_build_object(
      'customer_id', v_order.customer_id,
      'restaurant_id', v_order.restaurant_id,
      'total', v_order.total::double precision
    )
  );

  INSERT INTO idempotency_keys (
    actor_id, key, request_hash, order_id, response_status, response_body
  )
  VALUES (
    p_actor_id, p_key, p_request_hash, v_order.id, 201, v_order_json
  );

  outcome := 'CREATED';
  response_status := 201;
  order_json := v_order_json;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION fast_dispatch_offer(
  p_order_id UUID,
  p_candidate_ids UUID[],
  p_candidate_distances DOUBLE PRECISION[],
  p_timeout_seconds INTEGER
)
RETURNS TABLE (
  outcome TEXT,
  offer_id UUID,
  rider_id UUID,
  expires_at_ms BIGINT
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_status TEXT;
  v_rider_id UUID;
  v_tried UUID[];
  v_attempt INTEGER;
  v_sel_rider UUID;
  v_sel_dist DOUBLE PRECISION;
  v_offer_id UUID;
  v_expires_at TIMESTAMPTZ;
BEGIN
  SELECT o.status, o.rider_id
  INTO v_status, v_rider_id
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

  WITH pending_counts AS (
    SELECT doff.rider_id, COUNT(*)::int AS cnt
    FROM dispatch_offers doff
    WHERE doff.status = 'PENDING'
      AND doff.rider_id = ANY(p_candidate_ids)
      AND doff.expires_at > NOW()
    GROUP BY doff.rider_id
  )
  SELECT r.id, cand.distance_km
  INTO v_sel_rider, v_sel_dist
  FROM UNNEST(p_candidate_ids, p_candidate_distances) WITH ORDINALITY AS cand(id, distance_km, dist_rank)
  JOIN riders r ON r.id = cand.id
  LEFT JOIN pending_counts p ON p.rider_id = r.id
  WHERE r.active_orders < r.capacity
    AND (r.active_orders + COALESCE(p.cnt, 0)) < r.capacity
  ORDER BY
    (r.id = ANY(v_tried)) ASC,
    cand.dist_rank ASC
  LIMIT 1
  FOR UPDATE OF r SKIP LOCKED;

  IF v_sel_rider IS NULL THEN
    outcome := 'NO_RIDER_AVAILABLE';
    RETURN NEXT;
    RETURN;
  END IF;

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
      'distance_km', v_sel_dist
    )
  );

  outcome := 'OFFERED';
  offer_id := v_offer_id;
  rider_id := v_sel_rider;
  expires_at_ms := FLOOR(EXTRACT(EPOCH FROM v_expires_at) * 1000)::bigint;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION fast_accept_dispatch_offer(
  p_rider_id UUID,
  p_offer_id UUID
)
RETURNS TABLE (
  outcome TEXT,
  offer_status TEXT,
  order_json JSONB,
  cancelled_offers JSONB
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_offer RECORD;
  v_ord RECORD;
  v_rid RECORD;
  v_updated_order orders%ROWTYPE;
  v_cancelled JSONB;
BEGIN
  SELECT doff.id, doff.order_id, doff.rider_id, doff.status, (doff.expires_at <= NOW()) AS is_expired
  INTO v_offer
  FROM dispatch_offers doff
  WHERE doff.id = p_offer_id AND doff.rider_id = p_rider_id
  FOR UPDATE;

  IF NOT FOUND THEN
    outcome := 'NOT_FOUND';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_offer.status = 'EXPIRED' OR (v_offer.status = 'PENDING' AND v_offer.is_expired) THEN
    IF v_offer.status = 'PENDING' THEN
      UPDATE dispatch_offers
      SET status = 'EXPIRED', responded_at = NOW()
      WHERE id = p_offer_id AND status = 'PENDING';

      INSERT INTO order_events (order_id, event_type, metadata)
      VALUES (
        v_offer.order_id,
        'DISPATCH_OFFER_EXPIRED',
        jsonb_build_object('offer_id', p_offer_id, 'rider_id', p_rider_id, 'source', 'late_accept')
      );
    END IF;
    outcome := 'EXPIRED';
    offer_status := 'EXPIRED';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_offer.status <> 'PENDING' THEN
    outcome := 'NOT_PENDING';
    offer_status := v_offer.status;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT o.id, o.status, o.rider_id INTO v_ord FROM orders o WHERE o.id = v_offer.order_id FOR UPDATE;
  SELECT r.id, r.capacity, r.active_orders INTO v_rid FROM riders r WHERE r.id = p_rider_id FOR UPDATE;

  IF NOT FOUND THEN
    outcome := 'RIDER_NOT_FOUND';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_rid.active_orders >= v_rid.capacity THEN
    outcome := 'CAPACITY_EXCEEDED';
    RETURN NEXT;
    RETURN;
  END IF;

  UPDATE orders o
  SET rider_id = p_rider_id, assigned_at = NOW(), updated_at = NOW()
  WHERE o.id = v_offer.order_id
    AND o.status = 'READY'
    AND o.rider_id IS NULL
  RETURNING * INTO v_updated_order;

  IF NOT FOUND THEN
    outcome := 'ALREADY_ASSIGNED';
    RETURN NEXT;
    RETURN;
  END IF;

  UPDATE riders r
  SET active_orders = r.active_orders + 1
  WHERE r.id = p_rider_id AND r.active_orders < r.capacity;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Rider capacity invariant violated for rider %', p_rider_id;
  END IF;

  UPDATE dispatch_offers
  SET status = 'ACCEPTED', responded_at = NOW()
  WHERE id = p_offer_id AND status = 'PENDING';

  WITH cancelled AS (
    UPDATE dispatch_offers
    SET status = 'CANCELLED', responded_at = NOW()
    WHERE order_id = v_offer.order_id AND id <> p_offer_id AND status = 'PENDING'
    RETURNING id, rider_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('offer_id', c.id, 'rider_id', c.rider_id)), '[]'::jsonb)
  INTO v_cancelled
  FROM cancelled c;

  INSERT INTO order_events (order_id, event_type, metadata)
  VALUES (
    v_updated_order.id,
    'RIDER_ASSIGNED',
    jsonb_build_object('offer_id', p_offer_id, 'rider_id', p_rider_id)
  );

  outcome := 'ACCEPTED';
  offer_status := 'ACCEPTED';
  order_json := to_jsonb(v_updated_order);
  cancelled_offers := COALESCE(v_cancelled, '[]'::jsonb);
  RETURN NEXT;
END;
$$;
