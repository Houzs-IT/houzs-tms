-- The address of the courier's own public page of a parcel, as the courier gives it (D4).
-- The DO keeps it, and courier_pushes keeps the one that came with a message.
--
-- Reversing it loses the addresses. The status check fills them in again for parcels that are still open.
-- REVERSAL:
--   ALTER TABLE scm.delivery_orders DROP COLUMN courier_tracking_url;
--   ALTER TABLE tms.courier_pushes DROP COLUMN tracking_url;

ALTER TABLE scm.delivery_orders ADD COLUMN courier_tracking_url text;
GRANT SELECT (courier_tracking_url), UPDATE (courier_tracking_url) ON scm.delivery_orders TO tms_app;

ALTER TABLE tms.courier_pushes ADD COLUMN tracking_url text;
