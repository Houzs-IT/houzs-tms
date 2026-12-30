-- Staff can mark a packed parcel as collected when its courier has given no answer for a day (D19).
-- courier_outages keeps since when a courier gives no answer. The row goes when it answers.
-- manual_pickups keeps who marked a parcel, when and why.
--
-- Reversing it loses who marked which parcel. The parcels keep their status.
-- REVERSAL:
--   DROP TABLE tms.manual_pickups;
--   DROP TABLE tms.courier_outages;

CREATE TABLE tms.courier_outages (
  company_id bigint NOT NULL,
  courier_code tms.courier_code NOT NULL,
  no_answer_since timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, courier_code)
);

CREATE TABLE tms.manual_pickups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  delivery_order_id uuid NOT NULL,
  marked_by bigint NOT NULL,
  marked_at timestamptz NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX manual_pickups_of_do ON tms.manual_pickups (company_id, delivery_order_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON tms.courier_outages, tms.manual_pickups TO tms_app;

ALTER TABLE tms.courier_outages ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.courier_outages FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.manual_pickups ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.manual_pickups FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));
