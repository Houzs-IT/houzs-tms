import { bigint, integer, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { CourierCode, CourierErrorKind, CourierStatus } from '../courier/courier';

/** The ERP's status of a DO. */
export enum DoStatus {
  DRAFT = 'DRAFT',
  LOADED = 'LOADED',
  DISPATCHED = 'DISPATCHED',
  IN_TRANSIT = 'IN_TRANSIT',
  SIGNED = 'SIGNED',
  DELIVERED = 'DELIVERED',
  INVOICED = 'INVOICED',
  CANCELLED = 'CANCELLED',
}

export enum DeliveryType {
  LORRY = 'LORRY',
  POSTAGE = 'POSTAGE',
}

const scm = pgSchema('scm');
const tms = pgSchema('tms');

const doStatus = scm.enum('do_status', DoStatus);
const deliveryType = scm.enum('delivery_type', DeliveryType);
const courierCode = tms.enum('courier_code', CourierCode);
const courierStatus = tms.enum('courier_status', CourierStatus);
const courierErrorKind = tms.enum('courier_error_kind', CourierErrorKind);

const instant = (name: string) => timestamp(name, { withTimezone: true });

/** The columns of the ERP's delivery orders that the TMS uses. `tms_app` can read no others than those in D13. */
export const deliveryOrders = scm.table('delivery_orders', {
  id: uuid('id').primaryKey(),
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  doNumber: text('do_number').notNull(),
  soNumber: text('so_doc_no'),
  deliveryType: deliveryType('delivery_type').notNull(),
  doStatus: doStatus('status').notNull(),
  customerName: text('debtor_name').notNull(),
  state: text('state'),
  postcode: text('postcode'),
  courier: courierCode('courier_code'),
  trackingNo: text('courier_tracking_no'),
  courierStatus: courierStatus('courier_status'),
  courierStatusCode: text('courier_status_code'),
  courierStatusAt: instant('courier_status_at'),
  bookedAt: instant('courier_booked_at'),
  pickupSlotStart: instant('courier_pickup_slot_start'),
  pickupSlotEnd: instant('courier_pickup_slot_end'),
  weightG: integer('courier_weight_g'),
  billedWeightG: integer('courier_billed_weight_g'),
  feeEstimateSen: integer('courier_fee_estimate_sen'),
  feeActualSen: integer('courier_fee_actual_sen'),
  lastErrorKind: courierErrorKind('courier_last_error_kind'),
  lastErrorMessage: text('courier_last_error_msg'),
});

/** Who sends the parcels of a warehouse, and who collects them (D4). City and state stay empty until SPX says it needs them. */
export const courierSettings = tms.table('courier_settings', {
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  senderName: text('sender_name').notNull(),
  senderPhone: text('sender_phone').notNull(),
  senderAddress: text('sender_address').notNull(),
  senderPostcode: text('sender_postcode').notNull(),
  deliveryManName: text('delivery_man_name'),
  deliveryManPhone: text('delivery_man_phone'),
  updatedAt: instant('updated_at').notNull(),
  updatedBy: bigint('updated_by', { mode: 'number' }),
});
