-- Booking runs in the background (D24): one row per press of the button, and when the courier answered an attempt.
-- A job holds DO ids, sizes and results. It never holds a customer's name, phone or address.
--
-- Reversing it loses the jobs and the answer times.
-- REVERSAL:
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
  CHECK ((results IS NULL) = (finished_at IS NULL))
);
CREATE INDEX booking_jobs_unfinished ON tms.booking_jobs (company_id, created_at) WHERE finished_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON tms.booking_jobs TO tms_app;

ALTER TABLE tms.booking_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.booking_jobs FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE tms.courier_create_attempts ADD COLUMN answered_at timestamptz;
