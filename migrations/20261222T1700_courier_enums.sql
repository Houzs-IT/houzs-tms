-- The fixed-value types of the courier data (D6). The runner creates the tms schema itself, because its history table lives there (D20).
--
-- REVERSAL:
--   DROP TYPE tms.whatsapp_send_status;
--   DROP TYPE tms.courier_attempt_outcome;
--   DROP TYPE tms.courier_event_source;
--   DROP TYPE tms.courier_error_kind;
--   DROP TYPE tms.courier_status;
--   DROP TYPE tms.courier_code;

CREATE TYPE tms.courier_code AS ENUM ('FAKE', 'SPX');
CREATE TYPE tms.courier_status AS ENUM ('BOOKED', 'PACKED', 'IN_TRANSIT', 'DELIVERING', 'DELIVERED', 'PROBLEM', 'CANCELLED');
CREATE TYPE tms.courier_error_kind AS ENUM ('DATA', 'SYSTEM');
CREATE TYPE tms.courier_event_source AS ENUM ('WEBHOOK', 'HOURLY_CHECK', 'MANUAL', 'FAKE');
CREATE TYPE tms.courier_attempt_outcome AS ENUM ('OK', 'DATA_ERROR', 'SYSTEM_ERROR', 'NOT_SURE');
CREATE TYPE tms.whatsapp_send_status AS ENUM ('SENT', 'FAILED');
