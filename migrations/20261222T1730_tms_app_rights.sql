-- The Worker's database login and all it may do (D2, D13). It needs the ERP's delivery_type column to exist (D20).
-- The login has no password until the owner sets one, so nobody can sign in with it before that.
-- The two policies are needed because the ERP turns on row level security for every scm table: without them the login sees no rows.
--
-- REVERSAL:
--   DROP POLICY courier_tms_app_reads_postage ON scm.delivery_orders;
--   DROP POLICY courier_tms_app_updates_postage ON scm.delivery_orders;
--   REVOKE ALL ON scm.delivery_orders FROM tms_app;
--   REVOKE ALL ON tms.settings, tms.courier_settings, tms.courier_status_events, tms.courier_create_attempts,
--     tms.courier_scan_log, tms.tracking_links, tms.tracking_link_sends, tms.fake_courier_orders FROM tms_app;
--   REVOKE USAGE ON SCHEMA scm, tms FROM tms_app;
--   DROP ROLE tms_app;

CREATE ROLE tms_app LOGIN;

GRANT USAGE ON SCHEMA scm, tms TO tms_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  tms.settings, tms.courier_settings, tms.courier_status_events, tms.courier_create_attempts,
  tms.courier_scan_log, tms.tracking_links, tms.tracking_link_sends, tms.fake_courier_orders
TO tms_app;

GRANT SELECT (
  id, company_id, do_number, delivery_type, status, warehouse_id, so_doc_no,
  debtor_name, phone, address1, address2, city, state, postcode
) ON scm.delivery_orders TO tms_app;

GRANT SELECT (
  courier_code, courier_order_ref, courier_tracking_no, courier_status, courier_status_code, courier_status_at,
  courier_booked_at, courier_pickup_slot_start, courier_pickup_slot_end, courier_return_warehouse_id,
  courier_weight_g, courier_length_mm, courier_width_mm, courier_height_mm, courier_billed_weight_g,
  courier_declared_value_sen, courier_fee_estimate_sen, courier_fee_actual_sen,
  courier_packed_at, courier_packed_by, courier_last_error_kind, courier_last_error_msg,
  courier_cancelled_at, courier_cancelled_by, courier_cancel_reason
), UPDATE (
  courier_code, courier_order_ref, courier_tracking_no, courier_status, courier_status_code, courier_status_at,
  courier_booked_at, courier_pickup_slot_start, courier_pickup_slot_end, courier_return_warehouse_id,
  courier_weight_g, courier_length_mm, courier_width_mm, courier_height_mm, courier_billed_weight_g,
  courier_declared_value_sen, courier_fee_estimate_sen, courier_fee_actual_sen,
  courier_packed_at, courier_packed_by, courier_last_error_kind, courier_last_error_msg,
  courier_cancelled_at, courier_cancelled_by, courier_cancel_reason
) ON scm.delivery_orders TO tms_app;

CREATE POLICY courier_tms_app_reads_postage ON scm.delivery_orders FOR SELECT TO tms_app USING (delivery_type = 'POSTAGE');
CREATE POLICY courier_tms_app_updates_postage ON scm.delivery_orders FOR UPDATE TO tms_app USING (delivery_type = 'POSTAGE');
