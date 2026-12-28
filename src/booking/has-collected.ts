import { isCollected } from '../courier/status-label';
import type { DeliveryOrderRow } from '../db/courier-orders';
import type { StatusEventRow } from '../db/status-events';

/** Whether a status is about the courier order the DO has now. */
export const isOfParcel = (row: DeliveryOrderRow, event: StatusEventRow): boolean => event.deliveryOrderId === row.id && event.trackingNo === row.trackingNo;

/** Whether the courier has collected this DO's parcel. All its statuses count, because the last code can be one we do not know (D5). */
export const hasCollected = (row: DeliveryOrderRow, events: StatusEventRow[]): boolean =>
  row.courier !== null &&
  (isCollected(row.courier, row.courierStatus, row.courierStatusCode) || events.some((event) => isOfParcel(row, event) && isCollected(event.courier, event.status, event.statusCode)));
