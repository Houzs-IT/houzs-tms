-- What the courier really charged (spx-17).
-- courier_pushes keeps the fee and the billed weight that a message of the courier gave.
-- fee_checks holds, for each DO, since when the TMS asks for its fee, and when the bell about a high fee rang.
--
-- Reversing it loses the fees of messages that are not worked on yet, and the bells that rang ring again if it is applied again.
-- REVERSAL:
--   DROP TABLE tms.fee_checks;
--   ALTER TABLE tms.courier_pushes DROP COLUMN fee_actual_sen, DROP COLUMN billed_weight_g;

ALTER TABLE tms.courier_pushes
  ADD COLUMN fee_actual_sen integer CHECK (fee_actual_sen > 0),
  ADD COLUMN billed_weight_g integer CHECK (billed_weight_g > 0);

CREATE TABLE tms.fee_checks (
  company_id bigint NOT NULL,
  delivery_order_id uuid NOT NULL,
  first_asked_at timestamptz,
  bell_rang_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, delivery_order_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON tms.fee_checks TO tms_app;

ALTER TABLE tms.fee_checks ENABLE ROW LEVEL SECURITY;
CREATE POLICY tms_app_own_company ON tms.fee_checks FOR ALL TO tms_app
  USING (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint))
  WITH CHECK (company_id = (SELECT nullif(current_setting('tms.company_id', true), '')::bigint));
