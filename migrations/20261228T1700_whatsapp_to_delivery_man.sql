-- When the WhatsApp to the delivery man was sent, and when the TMS may try it next (D18). A scan that needs no message has neither.
--
-- Reversing it loses the times, and the messages that were still waiting are never sent.
-- REVERSAL:
--   DROP INDEX tms.courier_scan_log_whatsapp_waiting;
--   ALTER TABLE tms.courier_scan_log DROP COLUMN whatsapp_sent_at, DROP COLUMN whatsapp_next_try_at;

ALTER TABLE tms.courier_scan_log
  ADD COLUMN whatsapp_sent_at timestamptz,
  ADD COLUMN whatsapp_next_try_at timestamptz;
CREATE INDEX courier_scan_log_whatsapp_waiting ON tms.courier_scan_log (company_id, whatsapp_next_try_at) WHERE whatsapp_next_try_at IS NOT NULL;
