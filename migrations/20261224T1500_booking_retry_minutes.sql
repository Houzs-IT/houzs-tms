-- How long the TMS keeps trying a booking that fails each time, before it gives up and tells IT (D19). Each company sets its own.
--
-- Reversing it loses the companies' own choices.
-- REVERSAL:
--   ALTER TABLE tms.settings DROP COLUMN booking_retry_minutes;

ALTER TABLE tms.settings ADD COLUMN booking_retry_minutes integer NOT NULL DEFAULT 60 CHECK (booking_retry_minutes BETWEEN 30 AND 1440);
