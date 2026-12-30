-- Testers can make the fake courier give no answer, to try what staff do when a courier is down (D24).
-- One row per company, with until when. Nothing writes here where no courier is simulated.
--
-- REVERSAL:
--   DROP TABLE tms.fake_courier_outages;

CREATE TABLE tms.fake_courier_outages (
  company_id bigint PRIMARY KEY,
  until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON tms.fake_courier_outages TO tms_app;

ALTER TABLE tms.fake_courier_outages ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.fake_courier_outages FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));
