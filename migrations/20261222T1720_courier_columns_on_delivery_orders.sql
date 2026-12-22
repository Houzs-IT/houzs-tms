-- The courier's columns on the ERP's delivery orders (D1, D2, D4). All are empty until a courier order is made, so lorry DOs do not change.
-- Before this runs on production, the ERP's nightly backup must include the tms schema (D20):
-- a backup of scm alone cannot restore delivery_orders once its columns use tms types.
--
-- Reversing it loses the courier data. Dropping a column drops its checks and indexes.
-- REVERSAL:
--   ALTER TABLE scm.delivery_orders
--     DROP COLUMN courier_code,
--     DROP COLUMN courier_order_ref,
--     DROP COLUMN courier_tracking_no,
--     DROP COLUMN courier_status,
--     DROP COLUMN courier_status_code,
--     DROP COLUMN courier_status_at,
--     DROP COLUMN courier_booked_at,
--     DROP COLUMN courier_pickup_slot_start,
--     DROP COLUMN courier_pickup_slot_end,
--     DROP COLUMN courier_return_warehouse_id,
--     DROP COLUMN courier_weight_g,
--     DROP COLUMN courier_length_mm,
--     DROP COLUMN courier_width_mm,
--     DROP COLUMN courier_height_mm,
--     DROP COLUMN courier_billed_weight_g,
--     DROP COLUMN courier_declared_value_sen,
--     DROP COLUMN courier_fee_estimate_sen,
--     DROP COLUMN courier_fee_actual_sen,
--     DROP COLUMN courier_packed_at,
--     DROP COLUMN courier_packed_by,
--     DROP COLUMN courier_last_error_kind,
--     DROP COLUMN courier_last_error_msg,
--     DROP COLUMN courier_cancelled_at,
--     DROP COLUMN courier_cancelled_by,
--     DROP COLUMN courier_cancel_reason;

ALTER TABLE scm.delivery_orders
  ADD COLUMN courier_code tms.courier_code,
  ADD COLUMN courier_order_ref text CONSTRAINT courier_order_ref_length CHECK (char_length(courier_order_ref) BETWEEN 1 AND 31),
  ADD COLUMN courier_tracking_no text,
  ADD COLUMN courier_status tms.courier_status,
  ADD COLUMN courier_status_code text,
  ADD COLUMN courier_status_at timestamptz,
  ADD COLUMN courier_booked_at timestamptz,
  ADD COLUMN courier_pickup_slot_start timestamptz,
  ADD COLUMN courier_pickup_slot_end timestamptz,
  ADD COLUMN courier_return_warehouse_id uuid,
  ADD COLUMN courier_weight_g integer,
  ADD COLUMN courier_length_mm integer,
  ADD COLUMN courier_width_mm integer,
  ADD COLUMN courier_height_mm integer,
  ADD COLUMN courier_billed_weight_g integer,
  ADD COLUMN courier_declared_value_sen integer,
  ADD COLUMN courier_fee_estimate_sen integer,
  ADD COLUMN courier_fee_actual_sen integer,
  ADD COLUMN courier_packed_at timestamptz,
  ADD COLUMN courier_packed_by bigint,
  ADD COLUMN courier_last_error_kind tms.courier_error_kind,
  ADD COLUMN courier_last_error_msg text,
  ADD COLUMN courier_cancelled_at timestamptz,
  ADD COLUMN courier_cancelled_by bigint,
  ADD COLUMN courier_cancel_reason text;

CREATE UNIQUE INDEX courier_tracking_no_unique ON scm.delivery_orders (courier_code, courier_tracking_no) WHERE courier_tracking_no IS NOT NULL;
CREATE UNIQUE INDEX courier_order_ref_unique ON scm.delivery_orders (company_id, courier_order_ref) WHERE courier_order_ref IS NOT NULL;
CREATE INDEX courier_open_parcels ON scm.delivery_orders (company_id, courier_status) WHERE courier_status NOT IN ('DELIVERED', 'CANCELLED');
