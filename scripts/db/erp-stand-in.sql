CREATE SCHEMA scm;
CREATE TYPE scm.do_status AS ENUM ('DRAFT', 'LOADED', 'DISPATCHED', 'IN_TRANSIT', 'SIGNED', 'DELIVERED', 'INVOICED', 'CANCELLED');
CREATE TYPE scm.delivery_type AS ENUM ('LORRY', 'POSTAGE');
CREATE TABLE scm.delivery_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL,
  do_number text NOT NULL UNIQUE,
  so_doc_no text,
  debtor_name text NOT NULL,
  phone text,
  address1 text,
  address2 text,
  city text,
  state text,
  postcode text,
  warehouse_id uuid,
  status scm.do_status NOT NULL DEFAULT 'LOADED',
  delivery_type scm.delivery_type NOT NULL DEFAULT 'LORRY',
  local_total_sen integer NOT NULL DEFAULT 0,
  notes text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_delivery_orders_company_id ON scm.delivery_orders (company_id);
CREATE TABLE scm.mfg_sales_orders (doc_no text PRIMARY KEY);
ALTER TABLE scm.delivery_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE scm.mfg_sales_orders ENABLE ROW LEVEL SECURITY;
