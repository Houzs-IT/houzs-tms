-- One row for each SO of a collected parcel (D21). The row that must still send the link has a next try. A parcel whose SO was told already has no phone, no status and no next try.
--
-- Reversing it loses the times and the parcels that needed no message, and the links that were still waiting are never sent.
-- REVERSAL:
--   DROP INDEX tms.tracking_link_sends_waiting;
--   DROP INDEX tms.tracking_link_sends_once_per_parcel;
--   DELETE FROM tms.tracking_link_sends WHERE whatsapp_phone IS NULL OR whatsapp_status IS NULL;
--   ALTER TABLE tms.tracking_link_sends DROP COLUMN whatsapp_sent_at, DROP COLUMN whatsapp_next_try_at, ALTER COLUMN whatsapp_phone SET NOT NULL, ALTER COLUMN whatsapp_status SET NOT NULL;

ALTER TABLE tms.tracking_link_sends
  ALTER COLUMN whatsapp_phone DROP NOT NULL,
  ALTER COLUMN whatsapp_status DROP NOT NULL,
  ADD COLUMN whatsapp_sent_at timestamptz,
  ADD COLUMN whatsapp_next_try_at timestamptz;
CREATE UNIQUE INDEX tracking_link_sends_once_per_parcel ON tms.tracking_link_sends (company_id, tracking_link_id, delivery_order_id);
CREATE INDEX tracking_link_sends_waiting ON tms.tracking_link_sends (company_id, whatsapp_next_try_at) WHERE whatsapp_next_try_at IS NOT NULL;
