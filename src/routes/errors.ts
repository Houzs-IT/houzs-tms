/** The `error` code of a refusal that is not about sign-in or access. */
export enum ApiErrorCode {
  INVALID_QUERY = 'invalid_query',
  INVALID_BODY = 'invalid_body',
  WAREHOUSE_NOT_FOUND = 'warehouse_not_found',
  COURIER_NOT_AVAILABLE = 'courier_not_available',
  BOOKING_NOT_FOUND = 'booking_not_found',
  PARCEL_NOT_FOUND = 'parcel_not_found',
  NO_COURIER_ORDER = 'no_courier_order',
  PARCEL_BUSY = 'parcel_busy',
  BAD_SIGNATURE = 'bad_signature',
  PARCELS_REFUSED = 'parcels_refused',
  DATABASE_NOT_CONFIGURED = 'database_not_configured',
  ERP_NOT_CONFIGURED = 'erp_not_configured',
  ERP_UNAVAILABLE = 'erp_unavailable',
  ERP_REFUSED = 'erp_refused',
  SERVER_ERROR = 'server_error',
}

/** What users see while a connection is not set up. */
export const NOT_AVAILABLE = 'Courier is not available yet, please contact IT.';

/** What to log about an error. A failed query's own message is left out, because it holds what the user typed. */
export function errorForLog(error: Error): { name: string; code: string | null; reason: string } {
  const cause = error.cause instanceof Error ? error.cause : null;
  const code = cause !== null && 'code' in cause && typeof cause.code === 'string' ? cause.code : null;
  return { name: error.name, code, reason: cause === null ? error.message : cause.message };
}
