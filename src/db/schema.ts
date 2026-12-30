import { bigint, date, integer, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { BookingJobRequest, BookingResult } from '../booking/booking-result';
import { CourierCode, CourierErrorKind, CourierStatus, type ParcelToShip } from '../courier/courier';
import type { FakeOrder } from '../courier/fake/store';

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

/** Whether WhatsApp took a message. One that is still to be sent is FAILED too. */
export enum WhatsappSendStatus {
  SENT = 'SENT',
  FAILED = 'FAILED',
}

/** How an attempt to create a courier order ended. It starts as NOT_SURE, and without an error message it is still running or was cut off. */
export enum AttemptOutcome {
  OK = 'OK',
  DATA_ERROR = 'DATA_ERROR',
  SYSTEM_ERROR = 'SYSTEM_ERROR',
  NOT_SURE = 'NOT_SURE',
}

/** How the TMS came to know a status. MANUAL is a look-up because staff pressed a button, HOURLY_CHECK one by the timer (D19). */
export enum EventSource {
  WEBHOOK = 'WEBHOOK',
  HOURLY_CHECK = 'HOURLY_CHECK',
  MANUAL = 'MANUAL',
  FAKE = 'FAKE',
}

const scm = pgSchema('scm');
const tms = pgSchema('tms');

const doStatus = scm.enum('do_status', DoStatus);
const deliveryType = scm.enum('delivery_type', DeliveryType);
const courierCode = tms.enum('courier_code', CourierCode);
const courierStatus = tms.enum('courier_status', CourierStatus);
const courierErrorKind = tms.enum('courier_error_kind', CourierErrorKind);

const attemptOutcome = tms.enum('courier_attempt_outcome', AttemptOutcome);
const whatsappSendStatus = tms.enum('whatsapp_send_status', WhatsappSendStatus);
const eventSource = tms.enum('courier_event_source', EventSource);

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
  phone: text('phone'),
  address1: text('address1'),
  address2: text('address2'),
  city: text('city'),
  state: text('state'),
  postcode: text('postcode'),
  warehouseId: uuid('warehouse_id'),
  courier: courierCode('courier_code'),
  courierOrderRef: text('courier_order_ref'),
  trackingNo: text('courier_tracking_no'),
  trackingUrl: text('courier_tracking_url'),
  courierStatus: courierStatus('courier_status'),
  courierStatusCode: text('courier_status_code'),
  courierStatusAt: instant('courier_status_at'),
  bookedAt: instant('courier_booked_at'),
  pickupSlotStart: instant('courier_pickup_slot_start'),
  pickupSlotEnd: instant('courier_pickup_slot_end'),
  returnWarehouseId: uuid('courier_return_warehouse_id'),
  packedAt: instant('courier_packed_at'),
  packedBy: bigint('courier_packed_by', { mode: 'number' }),
  weightG: integer('courier_weight_g'),
  lengthMm: integer('courier_length_mm'),
  widthMm: integer('courier_width_mm'),
  heightMm: integer('courier_height_mm'),
  declaredValueSen: integer('courier_declared_value_sen'),
  billedWeightG: integer('courier_billed_weight_g'),
  feeEstimateSen: integer('courier_fee_estimate_sen'),
  feeActualSen: integer('courier_fee_actual_sen'),
  lastErrorKind: courierErrorKind('courier_last_error_kind'),
  lastErrorMessage: text('courier_last_error_msg'),
  etaFrom: date('courier_eta_from', { mode: 'string' }),
  etaTo: date('courier_eta_to', { mode: 'string' }),
  cancelledAt: instant('courier_cancelled_at'),
  cancelledBy: bigint('courier_cancelled_by', { mode: 'number' }),
  cancelReason: text('courier_cancel_reason'),
});

/** The exact order sent to the courier (D16), with the warehouse that `returnTo` came from. */
export interface SentOrder extends ParcelToShip {
  pickupSlot: { start: string; end: string };
  returnWarehouseId: string | null;
}

/** Every attempt to create a courier order. `answeredAt` stays empty while there is no answer. */
export const createAttempts = tms.table('courier_create_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  deliveryOrderId: uuid('delivery_order_id').notNull(),
  courier: courierCode('courier_code').notNull(),
  orderRef: text('order_ref').notNull(),
  attemptedBy: bigint('attempted_by', { mode: 'number' }).notNull(),
  outcome: attemptOutcome('outcome').notNull(),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  request: jsonb('request').$type<SentOrder>(),
  reply: jsonb('reply'),
  itToldAt: instant('it_told_at'),
  createdAt: instant('created_at').notNull().defaultNow(),
  answeredAt: instant('answered_at'),
});

/** Every status the courier gave a parcel (D5). `processedAt` stays empty until the ERP has it, and `notifiedAt` until its alerts and messages are sent. */
export const statusEvents = tms.table('courier_status_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  deliveryOrderId: uuid('delivery_order_id').notNull(),
  courier: courierCode('courier_code').notNull(),
  trackingNo: text('tracking_no').notNull(),
  statusCode: text('status_code').notNull(),
  status: courierStatus('courier_status'),
  occurredAt: instant('occurred_at').notNull(),
  receivedAt: instant('received_at').notNull(),
  source: eventSource('source').notNull(),
  raw: jsonb('raw').notNull(),
  processedAt: instant('processed_at'),
  notifiedAt: instant('notified_at'),
});

/** Each message of a courier's webhook (D24). `processedAt` stays empty until it is worked on. One about a fee only has no status. */
export const courierPushes = tms.table('courier_pushes', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  courier: courierCode('courier_code').notNull(),
  orderRef: text('order_ref').notNull(),
  trackingNo: text('tracking_no').notNull(),
  statusCode: text('status_code'),
  status: courierStatus('courier_status'),
  occurredAt: instant('occurred_at'),
  etaFrom: date('eta_from', { mode: 'string' }),
  etaTo: date('eta_to', { mode: 'string' }),
  trackingUrl: text('tracking_url'),
  feeActualSen: integer('fee_actual_sen'),
  billedWeightG: integer('billed_weight_g'),
  raw: jsonb('raw').notNull(),
  receivedAt: instant('received_at').notNull().defaultNow(),
  processedAt: instant('processed_at'),
});

/** Since when the TMS asks for the fee of a collected parcel, and when the bell about its high fee rang (spx-17). */
export const feeChecks = tms.table('fee_checks', {
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  deliveryOrderId: uuid('delivery_order_id').notNull(),
  firstAskedAt: instant('first_asked_at'),
  bellRangAt: instant('bell_rang_at'),
});

/** When the bell rang about a packed parcel that the courier did not collect in time (D19). */
export const pickupReminders = tms.table('pickup_reminders', {
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  deliveryOrderId: uuid('delivery_order_id').notNull(),
  bellRangAt: instant('bell_rang_at').notNull(),
});

/** Since when a courier gives no answer (D19). The row goes when it answers. */
export const courierOutages = tms.table('courier_outages', {
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  courier: courierCode('courier_code').notNull(),
  noAnswerSince: instant('no_answer_since').notNull(),
});

/** Who marked a parcel as collected while its courier gave no answer, when and why (D19). */
export const manualPickups = tms.table('manual_pickups', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  deliveryOrderId: uuid('delivery_order_id').notNull(),
  markedBy: bigint('marked_by', { mode: 'number' }).notNull(),
  markedAt: instant('marked_at').notNull(),
  reason: text('reason').notNull(),
});

/** Who is working on a DO now, and until when (D24). One at a time works on a DO. */
export const parcelTurns = tms.table('parcel_turns', {
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  deliveryOrderId: uuid('delivery_order_id').notNull(),
  holder: uuid('holder').notNull(),
  expiresAt: instant('expires_at').notNull(),
});

/** Every AWB scan of one of our parcels, also one that did not pack it (D4). The scan that packed it also holds the WhatsApp to the delivery man (D18): `whatsappNextTryAt` is set while it is still to be sent. */
export const scanLog = tms.table('courier_scan_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  deliveryOrderId: uuid('delivery_order_id').notNull(),
  warehouseId: uuid('warehouse_id').notNull(),
  scannedBy: bigint('scanned_by', { mode: 'number' }).notNull(),
  whatsappPhone: text('whatsapp_phone'),
  whatsappMessageId: text('whatsapp_message_id'),
  whatsappStatus: whatsappSendStatus('whatsapp_status'),
  whatsappError: text('whatsapp_error'),
  whatsappSentAt: instant('whatsapp_sent_at'),
  whatsappNextTryAt: instant('whatsapp_next_try_at'),
  createdAt: instant('created_at').notNull().defaultNow(),
});

/** The address of an SO's tracking page (D21). A revoked one stops working. */
export const trackingLinks = tms.table('tracking_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  soNumber: text('so_doc_no').notNull(),
  code: text('code').notNull(),
  createdAt: instant('created_at').notNull().defaultNow(),
  revokedAt: instant('revoked_at'),
});

/** One row for each SO of a collected parcel, with the WhatsApp of the link to the customer (D21). `whatsappNextTryAt` is set while it is still to be sent. A parcel whose SO was told already has no phone, status or next try. */
export const trackingLinkSends = tms.table('tracking_link_sends', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  trackingLinkId: uuid('tracking_link_id').notNull(),
  deliveryOrderId: uuid('delivery_order_id').notNull(),
  whatsappPhone: text('whatsapp_phone'),
  whatsappMessageId: text('whatsapp_message_id'),
  whatsappStatus: whatsappSendStatus('whatsapp_status'),
  whatsappError: text('whatsapp_error'),
  whatsappSentAt: instant('whatsapp_sent_at'),
  whatsappNextTryAt: instant('whatsapp_next_try_at'),
  createdAt: instant('created_at').notNull().defaultNow(),
});

/** One press of the booking button (D24). `results` holds the DOs that are done, and it is finished once all are. */
export const bookingJobs = tms.table('booking_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  requestedBy: bigint('requested_by', { mode: 'number' }).notNull(),
  request: jsonb('request').$type<BookingJobRequest>().notNull(),
  results: jsonb('results').$type<BookingResult[]>(),
  finishedAt: instant('finished_at'),
  createdAt: instant('created_at').notNull().defaultNow(),
});

/** Where the fake courier keeps its orders on staging (D24). `history` holds each time as text. */
export const fakeCourierOrders = tms.table('fake_courier_orders', {
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  orderRef: text('order_ref').notNull(),
  trackingNo: text('tracking_no').notNull(),
  recipientPostcode: text('recipient_postcode').notNull(),
  weightG: integer('weight_g').notNull(),
  billedWeightG: integer('billed_weight_g').notNull(),
  pickupDate: date('pickup_date', { mode: 'string' }),
  history: jsonb('history').$type<{ statusCode: FakeOrder['history'][number]['statusCode']; occurredAt: string }[]>().notNull(),
});

/** Until when a tester made the fake courier give no answer (D24). */
export const fakeCourierOutages = tms.table('fake_courier_outages', {
  companyId: bigint('company_id', { mode: 'number' }).primaryKey(),
  until: instant('until').notNull(),
});

/** What a company sets for itself (D4). The columns the code does not use yet are left out. */
export const settings = tms.table('settings', {
  companyId: bigint('company_id', { mode: 'number' }).notNull(),
  statusCheckMinutes: integer('status_check_minutes').notNull().default(60),
  lastStatusCheckAt: instant('last_status_check_at'),
  bookingRetryMinutes: integer('booking_retry_minutes').notNull().default(60),
  updatedAt: instant('updated_at').notNull().defaultNow(),
  updatedBy: bigint('updated_by', { mode: 'number' }),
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
