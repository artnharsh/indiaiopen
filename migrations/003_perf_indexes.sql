CREATE INDEX IF NOT EXISTS idx_dispatch_offers_order_pending
  ON dispatch_offers (order_id, expires_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_dispatch_offers_pending_expires
  ON dispatch_offers (expires_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_orders_ready_unassigned
  ON orders (ready_at ASC NULLS LAST, created_at ASC)
  WHERE status = 'READY' AND rider_id IS NULL;
