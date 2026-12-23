-- tms_app sees and writes only the company its transaction has set in tms.company_id (D13).
--
-- REVERSAL:
--   DROP POLICY tms_app_own_company ON tms.settings;
--   ALTER TABLE tms.settings DISABLE ROW LEVEL SECURITY;
--   DROP POLICY tms_app_own_company ON tms.courier_settings;
--   ALTER TABLE tms.courier_settings DISABLE ROW LEVEL SECURITY;
--   DROP POLICY tms_app_own_company ON tms.courier_status_events;
--   ALTER TABLE tms.courier_status_events DISABLE ROW LEVEL SECURITY;
--   DROP POLICY tms_app_own_company ON tms.courier_create_attempts;
--   ALTER TABLE tms.courier_create_attempts DISABLE ROW LEVEL SECURITY;
--   DROP POLICY tms_app_own_company ON tms.courier_scan_log;
--   ALTER TABLE tms.courier_scan_log DISABLE ROW LEVEL SECURITY;
--   DROP POLICY tms_app_own_company ON tms.tracking_links;
--   ALTER TABLE tms.tracking_links DISABLE ROW LEVEL SECURITY;
--   DROP POLICY tms_app_own_company ON tms.tracking_link_sends;
--   ALTER TABLE tms.tracking_link_sends DISABLE ROW LEVEL SECURITY;
--   DROP POLICY tms_app_own_company ON tms.fake_courier_orders;
--   ALTER TABLE tms.fake_courier_orders DISABLE ROW LEVEL SECURITY;
--   DROP POLICY courier_tms_app_reads_postage ON scm.delivery_orders;
--   DROP POLICY courier_tms_app_updates_postage ON scm.delivery_orders;
--   CREATE POLICY courier_tms_app_reads_postage ON scm.delivery_orders FOR SELECT TO tms_app USING (delivery_type = 'POSTAGE');
--   CREATE POLICY courier_tms_app_updates_postage ON scm.delivery_orders FOR UPDATE TO tms_app USING (delivery_type = 'POSTAGE');

DROP POLICY courier_tms_app_reads_postage ON scm.delivery_orders;
DROP POLICY courier_tms_app_updates_postage ON scm.delivery_orders;
CREATE POLICY courier_tms_app_reads_postage ON scm.delivery_orders FOR SELECT TO tms_app
  USING (delivery_type = 'POSTAGE' AND company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));
CREATE POLICY courier_tms_app_updates_postage ON scm.delivery_orders FOR UPDATE TO tms_app
  USING (delivery_type = 'POSTAGE' AND company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (delivery_type = 'POSTAGE' AND company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.settings FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.courier_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.courier_settings FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.courier_status_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.courier_status_events FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.courier_create_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.courier_create_attempts FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.courier_scan_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.courier_scan_log FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.tracking_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.tracking_links FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.tracking_link_sends ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.tracking_link_sends FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.fake_courier_orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.fake_courier_orders FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));
