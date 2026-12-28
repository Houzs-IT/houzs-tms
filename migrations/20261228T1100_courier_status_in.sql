-- The courier's statuses come in by themselves (D5, D19).
-- courier_pushes keeps each message of the courier's webhook from the moment it is answered until it is worked on.
-- courier_eta_from and courier_eta_to are the days in Malaysia between which the courier expects to deliver.
-- A status the courier gives twice, such as a second failed delivery, is kept twice, so staff see every step.
--
-- Reversing it loses the messages, the expected days, and every repeat of a status but the first.
-- REVERSAL:
--   DELETE FROM tms.courier_status_events later USING tms.courier_status_events first
--     WHERE first.courier_code = later.courier_code AND first.tracking_no = later.tracking_no
--       AND first.status_code = later.status_code AND first.occurred_at < later.occurred_at;
--   ALTER TABLE tms.courier_status_events DROP CONSTRAINT courier_status_events_once;
--   ALTER TABLE tms.courier_status_events ADD CONSTRAINT courier_status_events_courier_code_tracking_no_status_code_key
--     UNIQUE (courier_code, tracking_no, status_code);
--   ALTER TABLE scm.delivery_orders DROP COLUMN courier_eta_from, DROP COLUMN courier_eta_to;
--   DROP TABLE tms.courier_pushes;

CREATE TABLE tms.courier_pushes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  courier_code tms.courier_code NOT NULL,
  order_ref text NOT NULL,
  tracking_no text NOT NULL,
  status_code text,
  courier_status tms.courier_status,
  occurred_at timestamptz,
  eta_from date,
  eta_to date,
  raw jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status_code IS NULL) = (occurred_at IS NULL))
);
CREATE INDEX courier_pushes_unprocessed ON tms.courier_pushes (company_id, received_at) WHERE processed_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON tms.courier_pushes TO tms_app;

ALTER TABLE tms.courier_pushes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.courier_pushes FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));

ALTER TABLE scm.delivery_orders
  ADD COLUMN courier_eta_from date,
  ADD COLUMN courier_eta_to date;

GRANT SELECT (courier_eta_from, courier_eta_to), UPDATE (courier_eta_from, courier_eta_to) ON scm.delivery_orders TO tms_app;

ALTER TABLE tms.courier_status_events DROP CONSTRAINT courier_status_events_courier_code_tracking_no_status_code_key;
ALTER TABLE tms.courier_status_events ADD CONSTRAINT courier_status_events_once UNIQUE (courier_code, tracking_no, status_code, occurred_at);
