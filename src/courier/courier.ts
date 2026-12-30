/** Which courier carries a parcel (D6). */
export enum CourierCode {
  FAKE = 'FAKE',
  SPX = 'SPX',
}

/** Our own parcel status (D5). PACKED comes from our AWB scan, never from a courier. */
export enum CourierStatus {
  BOOKED = 'BOOKED',
  PACKED = 'PACKED',
  IN_TRANSIT = 'IN_TRANSIT',
  DELIVERING = 'DELIVERING',
  DELIVERED = 'DELIVERED',
  PROBLEM = 'PROBLEM',
  CANCELLED = 'CANCELLED',
}

/** What went wrong with a PROBLEM parcel. For filtering and labels only; the database stores PROBLEM and the courier's code (D5). */
export enum ProblemStatus {
  PICKUP_FAILED = 'PICKUP_FAILED',
  ON_HOLD = 'ON_HOLD',
  DAMAGED = 'DAMAGED',
  LOST = 'LOST',
  RETURNING = 'RETURNING',
  RETURN_FAILED = 'RETURN_FAILED',
  RETURNED = 'RETURNED',
}

/** Who fixes a failure: DATA is Purchasing, SYSTEM is IT. A courier error nobody recognises is SYSTEM (D24). */
export enum CourierErrorKind {
  DATA = 'DATA',
  SYSTEM = 'SYSTEM',
}

/** How a courier call ended for one parcel. NOT_SURE means it may have happened: look the parcel up before trying again (D24). */
export enum Outcome {
  OK = 'ok',
  FAILED = 'failed',
  NOT_SURE = 'not_sure',
}

/** Why a call failed. `message` is plain words for staff; `rawCode` and `rawReply` are what the courier sent. */
export interface CourierFailure {
  kind: CourierErrorKind;
  message: string;
  rawCode: string | null;
  rawReply: unknown;
}

/** The result of asking the courier something. Asking changes nothing, so it is never NOT_SURE. */
export type Answer<T> = { outcome: Outcome.OK; value: T } | { outcome: Outcome.FAILED; failure: CourierFailure };

/** Whether the courier answered at all. A refusal of the question about this parcel is an answer; a courier that is down, that we cannot read or that refuses our login gives none (D19). */
export const isAnswer = (result: Answer<unknown>): boolean => result.outcome === Outcome.OK || result.failure.kind === CourierErrorKind.DATA;

/** The result of changing something at the courier. */
export type ActionResult<T> = Answer<T> | { outcome: Outcome.NOT_SURE; failure: CourierFailure };

/** One parcel's result in a batch. `id` is the order ref or tracking number that was passed in. */
export interface ParcelResult<R> {
  id: string;
  result: R;
}

/** Where a parcel leaves from or goes to. */
export interface CourierPlace {
  address: string;
  postcode: string;
}

/** A sender, recipient or return address. */
export interface CourierContact extends CourierPlace {
  name: string;
  phone: string;
}

/** What is inside the parcel, for the courier's item description. */
export interface ParcelItem {
  name: string;
  quantity: number;
}

/** A parcel to price. Sizes are optional at the courier, so each may be null. A price needs no names or phones, and `orderRef` only names the parcel in the answer. */
export interface ParcelToPrice {
  orderRef: string;
  sender: CourierPlace;
  recipient: CourierPlace;
  weightG: number;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  declaredValueSen: number;
}

/** A parcel to book. */
export interface ParcelToShip extends ParcelToPrice {
  sender: CourierContact;
  recipient: CourierContact;
  returnTo: CourierContact;
  items: ParcelItem[];
}

/** A pickup window the courier offers. */
export interface PickupSlot {
  start: Date;
  end: Date;
}

/** A parcel to book, with the pickup slot the staff member chose. */
export interface CourierOrder extends ParcelToShip {
  pickupSlot: PickupSlot;
}

/** A booked parcel. `trackingUrl` is the courier's own public page of it, and null when the courier gives none. */
export interface BookedParcel {
  trackingNo: string;
  feeEstimateSen: number;
  trackingUrl: string | null;
}

/** One status from the courier. `status` is null for a code we do not know (D5). */
export interface StatusUpdate {
  status: CourierStatus | null;
  statusCode: string;
  occurredAt: Date;
  raw: unknown;
}

/** A status that was looked up. `occurredAt` is null when the courier does not say when. `isTimeExact` is false when it is only the time of the status before it. */
export interface FoundStatus extends Omit<StatusUpdate, 'occurredAt'> {
  occurredAt: Date | null;
  isTimeExact: boolean;
}

/** What the courier says an order was made with. Each is null when it does not say. `pickupDate` is the day in Malaysia, as `2026-12-24`. */
export interface BookedDetails {
  pickupDate: string | null;
  weightG: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  declaredValueSen: number | null;
}

/** The days in Malaysia between which the courier expects to deliver, as `2026-12-24`. Both are the same when it names one day. */
export interface ExpectedDelivery {
  from: string;
  to: string;
}

/** What the courier knows about a parcel. `history` is oldest first and holds at least the current status. `expected` is null when the courier does not say, and so is `trackingUrl`, its own public page of the parcel. */
export interface FoundParcel {
  orderRef: string;
  trackingNo: string;
  booked: BookedDetails;
  expected: ExpectedDelivery | null;
  trackingUrl: string | null;
  history: FoundStatus[];
}

/** What the courier really charged, and the weight it charged for. The weight is null when the courier did not say. */
export interface ActualFee {
  feeSen: number;
  billedWeightG: number | null;
}

/** A printable AWB file with one page per parcel. */
export interface LabelFile {
  contentType: string;
  bytes: Uint8Array;
}

/** `file` holds every label that worked, and is null when none did. `failures` lists the others. */
export interface Labels {
  file: LabelFile | null;
  failures: { trackingNo: string; failure: CourierFailure }[];
}

/** A message the courier sent to our webhook, exactly as received. The signature covers the raw body. */
export interface PushRequest {
  headers: Headers;
  body: string;
}

/** A verified push. A courier may send a status, a fee, or both. */
export interface StatusPush {
  orderRef: string;
  trackingNo: string;
  update: StatusUpdate | null;
  expected: ExpectedDelivery | null;
  trackingUrl: string | null;
  actualFee: ActualFee | null;
}

/** Whether a push can be trusted and read. */
export enum PushOutcome {
  ACCEPTED = 'accepted',
  BAD_SIGNATURE = 'bad_signature',
  UNREADABLE = 'unreadable',
}

/** The result of reading a push. */
export type PushReading = { outcome: PushOutcome.ACCEPTED; push: StatusPush } | { outcome: PushOutcome.BAD_SIGNATURE | PushOutcome.UNREADABLE };

/** What the courier accepts. The weight must be over `weightOverG`, not equal to it. `labels` refuses parcels past `maxLabelsPerFile`. */
export interface CourierLimits {
  weightOverG: number;
  maxWeightG: number;
  maxSideMm: number;
  maxOrderRefLength: number;
  maxNameLength: number;
  maxAddressLength: number;
  maxLabelsPerFile: number;
}

/** What one of the courier's own status codes means: our status, which problem it is if any, and the words staff see. */
export type StatusMeaning =
  | { status: Exclude<CourierStatus, CourierStatus.PROBLEM>; label: string }
  | { status: CourierStatus.PROBLEM; problem: ProblemStatus; label: string };

/** The two ways to look a parcel up. */
export enum FindBy {
  ORDER_REF = 'order_ref',
  TRACKING_NO = 'tracking_no',
}

/**
 * Everything the TMS asks of a courier (D24). One adapter per courier; nothing outside it knows the courier's codes, units or field names.
 *
 * Batch calls take any number of parcels and answer once for each, in the order given. They never throw for a courier failure.
 * `createOrders` answers NOT_SURE for an order ref the courier already has, whatever else is wrong with the order.
 * `findOrders` answers null when the courier has no such order, and FAILED when it could not be asked.
 * `cancelOrders` answers OK for a parcel that is already cancelled.
 * `actualFees` answers null until the courier has charged.
 */
export interface Courier {
  readonly code: CourierCode;
  readonly limits: CourierLimits;
  readonly statuses: ReadonlyMap<string, StatusMeaning>;
  pickupSlots(): Promise<Answer<PickupSlot[]>>;
  estimateFees(parcels: ParcelToPrice[]): Promise<ParcelResult<Answer<number>>[]>;
  createOrders(orders: CourierOrder[]): Promise<ParcelResult<ActionResult<BookedParcel>>[]>;
  findOrders(by: FindBy, ids: string[]): Promise<ParcelResult<Answer<FoundParcel | null>>[]>;
  cancelOrders(trackingNos: string[]): Promise<ParcelResult<ActionResult<null>>[]>;
  labels(trackingNos: string[]): Promise<Labels>;
  actualFees(trackingNos: string[]): Promise<ParcelResult<Answer<ActualFee | null>>[]>;
  readStatusPush(request: PushRequest): Promise<PushReading>;
}
