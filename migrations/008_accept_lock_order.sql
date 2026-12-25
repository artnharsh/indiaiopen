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
  -- Acquire orders row lock BEFORE dispatch_offers so concurrent order transitions
  -- (orders -> dispatch_offers) and offer acceptance never invert lock order.
  PERFORM 1 FROM orders
  WHERE id = (
    SELECT d.order_id
    FROM dispatch_offers d
    WHERE d.id = p_offer_id AND d.rider_id = p_rider_id
  )
  FOR UPDATE;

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
