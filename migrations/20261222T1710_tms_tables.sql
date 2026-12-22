-- The TMS's own tables (D4, D16, D18, D19, D21, D24). No foreign key leaves the tms schema:
-- the ERP's staging refresh truncates scm and public with CASCADE, which would empty any table that points there.
--
-- Reversing it loses the rows.
-- REVERSAL:
--   DROP TABLE tms.fake_courier_orders;
--   DROP TABLE tms.tracking_link_sends;
--   DROP TABLE tms.tracking_links;
--   DROP TABLE tms.courier_scan_log;
--   DROP TABLE tms.courier_create_attempts;
--   DROP TABLE tms.courier_status_events;
--   DROP TABLE tms.courier_settings;
--   DROP TABLE tms.settings;

CREATE TABLE tms.settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL UNIQUE,
  status_check_minutes integer NOT NULL DEFAULT 60 CHECK (status_check_minutes >= 15),
  last_status_check_at timestamptz,
  keep_sent_contacts_months integer NOT NULL DEFAULT 12 CHECK (keep_sent_contacts_months > 0),
  keep_failed_requests_days integer NOT NULL DEFAULT 90 CHECK (keep_failed_requests_days > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by bigint
);

CREATE TABLE tms.courier_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  warehouse_id uuid NOT NULL,
  sender_name text NOT NULL,
  sender_phone text NOT NULL,
  sender_address text NOT NULL,
  sender_postcode text NOT NULL,
  sender_city text,
  sender_state text,
  delivery_man_name text,
  delivery_man_phone text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by bigint,
  UNIQUE (company_id, warehouse_id)
);

CREATE TABLE tms.courier_status_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  delivery_order_id uuid NOT NULL,
  courier_code tms.courier_code NOT NULL,
  tracking_no text NOT NULL,
  status_code text NOT NULL,
  courier_status tms.courier_status,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  source tms.courier_event_source NOT NULL,
  raw jsonb NOT NULL,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (courier_code, tracking_no, status_code)
);
CREATE INDEX courier_status_events_delivery_order ON tms.courier_status_events (company_id, delivery_order_id, occurred_at);
CREATE INDEX courier_status_events_unprocessed ON tms.courier_status_events (received_at) WHERE processed_at IS NULL;

CREATE TABLE tms.courier_create_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  delivery_order_id uuid NOT NULL,
  courier_code tms.courier_code NOT NULL,
  order_ref text NOT NULL,
  attempted_by bigint NOT NULL,
  outcome tms.courier_attempt_outcome NOT NULL,
  error_code text,
  error_message text,
  request jsonb,
  reply jsonb,
  it_told_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX courier_create_attempts_delivery_order ON tms.courier_create_attempts (company_id, delivery_order_id, created_at);
CREATE INDEX courier_create_attempts_with_request ON tms.courier_create_attempts (created_at) WHERE request IS NOT NULL;

CREATE TABLE tms.courier_scan_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  delivery_order_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  scanned_by bigint NOT NULL,
  whatsapp_phone text,
  whatsapp_message_id text,
  whatsapp_status tms.whatsapp_send_status,
  whatsapp_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX courier_scan_log_delivery_order ON tms.courier_scan_log (company_id, delivery_order_id, created_at);

CREATE TABLE tms.tracking_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  so_doc_no text NOT NULL,
  code text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE UNIQUE INDEX tracking_links_one_working_link_per_so ON tms.tracking_links (company_id, so_doc_no) WHERE revoked_at IS NULL;

CREATE TABLE tms.tracking_link_sends (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  tracking_link_id uuid NOT NULL REFERENCES tms.tracking_links (id),
  delivery_order_id uuid NOT NULL,
  whatsapp_phone text NOT NULL,
  whatsapp_message_id text,
  whatsapp_status tms.whatsapp_send_status NOT NULL,
  whatsapp_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tracking_link_sends_delivery_order ON tms.tracking_link_sends (company_id, delivery_order_id, created_at);

CREATE TABLE tms.fake_courier_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  order_ref text NOT NULL,
  tracking_no text NOT NULL UNIQUE,
  recipient_postcode text NOT NULL,
  weight_g integer NOT NULL,
  billed_weight_g integer NOT NULL,
  history jsonb NOT NULL CHECK (jsonb_typeof(history) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, order_ref)
);
