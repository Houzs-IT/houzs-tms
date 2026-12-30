-- When the bell rang about a packed parcel that the courier did not collect in time (D19). One row for each DO.
--
-- Reversing it forgets which bells rang, so they ring again if it is applied again.
-- REVERSAL:
--   DROP TABLE tms.pickup_reminders;

CREATE TABLE tms.pickup_reminders (
  company_id bigint NOT NULL,
  delivery_order_id uuid NOT NULL,
  bell_rang_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, delivery_order_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON tms.pickup_reminders TO tms_app;

ALTER TABLE tms.pickup_reminders ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.pickup_reminders FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));
