-- Booking runs in the background (D24): one row per press of the button, and when the courier answered an attempt.
-- A job holds DO ids, sizes and results. It never holds a customer's name, phone or address.
-- parcel_turns holds who is working on a DO now, so that one at a time does.
-- notified_at on a status is when its alerts and messages were sent; processed_at is about the ERP only.
--
-- Reversing it loses the jobs, the turns, the answer times and the notified times.
-- REVERSAL:
--   ALTER TABLE tms.fake_courier_orders DROP COLUMN pickup_date;
--   ALTER TABLE tms.courier_status_events DROP COLUMN notified_at;
--   DROP TABLE tms.parcel_turns;
--   ALTER TABLE tms.courier_create_attempts DROP COLUMN answered_at;
--   DROP TABLE tms.booking_jobs;

CREATE TABLE tms.booking_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  requested_by bigint NOT NULL,
  request jsonb NOT NULL,
  results jsonb CHECK (jsonb_typeof(results) = 'array'),
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (finished_at IS NULL OR results IS NOT NULL)
);
CREATE INDEX booking_jobs_unfinished ON tms.booking_jobs (company_id, created_at) WHERE finished_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON tms.booking_jobs TO tms_app;

ALTER TABLE tms.booking_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.booking_jobs FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.courier_create_attempts ADD COLUMN answered_at timestamptz;

CREATE TABLE tms.parcel_turns (
  company_id bigint NOT NULL,
  delivery_order_id uuid NOT NULL,
  holder uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, delivery_order_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON tms.parcel_turns TO tms_app;

ALTER TABLE tms.parcel_turns ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.parcel_turns FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.courier_status_events ADD COLUMN notified_at timestamptz;
ALTER TABLE tms.fake_courier_orders ADD COLUMN pickup_date date;
