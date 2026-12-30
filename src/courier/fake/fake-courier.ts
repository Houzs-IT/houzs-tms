import {
  CourierCode,
  CourierErrorKind,
  FindBy,
  Outcome,
  type ActionResult,
  type ActualFee,
  type Answer,
  type BookedParcel,
  type Courier,
  type CourierFailure,
  type CourierLimits,
  type CourierOrder,
  type ExpectedDelivery,
  type FoundParcel,
  type Labels,
  type ParcelResult,
  type ParcelToPrice,
  type ParcelToShip,
  type PickupSlot,
  type PushReading,
  type PushRequest,
} from '../courier';
import { malaysiaDate } from '../malaysia-time';
import { parcelProblems, priceProblems } from '../parcel-problems';
import { SPX_LIMITS } from '../spx/limits';
import { sampleLabel } from './label';
import { readFakePush, signedFakePush, type FakePushBody } from './push';
import { FAKE_STATUSES, FakeStatusCode } from './statuses';
import type { FakeOrder, FakeOrderStore } from './store';

/** Customer postcodes that make the fake courier fail. No real Malaysian postcode starts with 00. */
export enum FakePostcode {
  NOT_COVERED = '00001',
  COURIER_DOWN = '00002',
  REPLY_LOST = '00003',
}

const POSTCODE_LOOKUP = new Map<string, FakePostcode>(Object.values(FakePostcode).map((postcode) => [postcode, postcode]));

const STATUS_CODE_LOOKUP = new Map<string, FakeStatusCode>(Object.values(FakeStatusCode).map((code) => [code, code]));

/** SPX's published Malaysian limits, so a parcel the fake accepts is one SPX should accept. */
export const FAKE_LIMITS: CourierLimits = SPX_LIMITS;

const FIRST_KG_SEN = 800;
const EXTRA_KG_SEN = 150;
const VOLUME_MM3_PER_G = 5_000;

const SLOT_DAYS = 5;
const FASTEST_DAYS = 2;
const SLOWEST_DAYS = 4;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MALAYSIA_OFFSET_MS = 8 * HOUR_MS;
const SLOT_START_HOUR = 10;
const SLOT_END_HOUR = 19;

const CODES_BEFORE_CHARGING: ReadonlySet<FakeStatusCode | undefined> = new Set([
  FakeStatusCode.PENDING_PICKUP,
  FakeStatusCode.PICKUP_FAILED,
  FakeStatusCode.CANCELLED,
]);

const feeSen = (weightG: number) => FIRST_KG_SEN + EXTRA_KG_SEN * Math.max(0, Math.ceil(weightG / 1_000) - 1);

function billedWeightG(parcel: ParcelToShip): number {
  const volume = (parcel.lengthMm ?? 0) * (parcel.widthMm ?? 0) * (parcel.heightMm ?? 0);
  return Math.max(parcel.weightG, Math.ceil(volume / VOLUME_MM3_PER_G));
}

const daysAfter = (day: string, days: number) => new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);

const expectedDelivery = ({ pickupDate }: FakeOrder): ExpectedDelivery | null =>
  pickupDate === null ? null : { from: daysAfter(pickupDate, FASTEST_DAYS), to: daysAfter(pickupDate, SLOWEST_DAYS) };

const newTrackingNo = () => `TEST${Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => String(byte % 10)).join('')}`;

const lastKnownCode = (order: FakeOrder) =>
  order.history
    .map((entry) => STATUS_CODE_LOOKUP.get(entry.statusCode))
    .findLast((code) => code !== undefined);

const actualFee = (order: FakeOrder): ActualFee | null =>
  CODES_BEFORE_CHARGING.has(lastKnownCode(order)) ? null : { feeSen: feeSen(order.billedWeightG), billedWeightG: order.billedWeightG };

function failure(kind: CourierErrorKind, message: string, rawCode: string | null): CourierFailure {
  return { kind, message, rawCode, rawReply: rawCode === null ? null : { code: rawCode, message } };
}

const ok = <T>(value: T): { outcome: Outcome.OK; value: T } => ({ outcome: Outcome.OK, value });

const failed = (reason: CourierFailure): { outcome: Outcome.FAILED; failure: CourierFailure } => ({ outcome: Outcome.FAILED, failure: reason });

const notSure = (reason: CourierFailure): { outcome: Outcome.NOT_SURE; failure: CourierFailure } => ({ outcome: Outcome.NOT_SURE, failure: reason });

const replyLost = () => failure(CourierErrorKind.SYSTEM, 'The courier did not answer in time.', null);

const courierDown = () => failure(CourierErrorKind.SYSTEM, 'The courier cannot be reached.', 'COURIER_DOWN');

const DUPLICATE_REF = failure(CourierErrorKind.SYSTEM, 'The courier already has an order with this reference.', 'DUPLICATE_REF');

const storeFailure = (message: string, error: unknown): CourierFailure => ({
  kind: CourierErrorKind.SYSTEM,
  message,
  rawCode: null,
  rawReply: error instanceof Error ? error.message : String(error),
});

const couldNotAsk = (error: unknown) => storeFailure('The courier cannot be reached.', error);

const mayHaveHappened = (error: unknown) => notSure(storeFailure('The courier did not answer in time.', error));

const unknownParcel = () => failure(CourierErrorKind.DATA, 'The courier has no parcel with this tracking number.', 'NOT_FOUND');

function refusal(parcel: ParcelToPrice, problems: string[]): CourierFailure | null {
  const trigger = POSTCODE_LOOKUP.get(parcel.recipient.postcode);
  if (trigger === FakePostcode.COURIER_DOWN) {
    return courierDown();
  }
  const all = trigger === FakePostcode.NOT_COVERED ? [...problems, 'The courier does not deliver to this postcode.'] : problems;
  return all.length === 0 ? null : failure(CourierErrorKind.DATA, all.join(' '), 'INVALID_ORDER');
}

const eachParcel = <T, R>(
  parcels: T[],
  idOf: (parcel: T) => string,
  ask: (parcel: T) => Promise<R>,
  whenStoreFails: (error: unknown) => R,
): Promise<ParcelResult<R>[]> => Promise.all(parcels.map(async (parcel) => ({ id: idOf(parcel), result: await ask(parcel).catch(whenStoreFails) })));

/** A pretend courier that behaves like a real one, for staging and tests until the SPX key arrives (D24). */
export class FakeCourier implements Courier {
  readonly code = CourierCode.FAKE;
  readonly limits = FAKE_LIMITS;
  readonly statuses = FAKE_STATUSES;
  readonly #store: FakeOrderStore;
  readonly #now: () => Date;
  readonly #pushSecret: string;

  constructor(options: { store: FakeOrderStore; now: () => Date; pushSecret: string }) {
    this.#store = options.store;
    this.#now = options.now;
    this.#pushSecret = options.pushSecret;
  }

  async pickupSlots(): Promise<Answer<PickupSlot[]>> {
    const outage = await this.#outage();
    return outage === null ? ok(this.#offeredSlots()) : failed(outage);
  }

  async estimateFees(parcels: ParcelToPrice[]): Promise<ParcelResult<Answer<number>>[]> {
    const outage = await this.#outage();
    return parcels.map((parcel) => {
      const refused = outage ?? refusal(parcel, priceProblems(parcel, FAKE_LIMITS));
      return { id: parcel.orderRef, result: refused === null ? ok(feeSen(parcel.weightG)) : failed(refused) };
    });
  }

  createOrders(orders: CourierOrder[]): Promise<ParcelResult<ActionResult<BookedParcel>>[]> {
    return this.#eachUnlessDown(orders, (order) => order.orderRef, (order) => this.#book(order), mayHaveHappened);
  }

  findOrders(by: FindBy, ids: string[]): Promise<ParcelResult<Answer<FoundParcel | null>>[]> {
    const lookUp = async (id: string): Promise<Answer<FoundParcel | null>> => {
      const order = await this.#store.find(by, id);
      if (order === null) return ok(null);
      const history = order.history.map((entry) => ({ ...entry, status: FAKE_STATUSES.get(entry.statusCode)?.status ?? null, isTimeExact: true, raw: entry }));
      const booked = { pickupDate: order.pickupDate, weightG: order.weightG, lengthMm: null, widthMm: null, heightMm: null, declaredValueSen: null };
      return ok({ orderRef: order.orderRef, trackingNo: order.trackingNo, booked, expected: expectedDelivery(order), trackingUrl: null, history });
    };
    return this.#eachUnlessDown(ids, (id) => id, lookUp, (error) => failed(couldNotAsk(error)));
  }

  cancelOrders(trackingNos: string[]): Promise<ParcelResult<ActionResult<null>>[]> {
    return this.#eachUnlessDown(trackingNos, (trackingNo) => trackingNo, (trackingNo) => this.#cancel(trackingNo), mayHaveHappened);
  }

  async labels(trackingNos: string[]): Promise<Labels> {
    const lookUp = async (trackingNo: string): Promise<Answer<FakeOrder>> => {
      const order = await this.#store.find(FindBy.TRACKING_NO, trackingNo);
      if (order === null) return failed(unknownParcel());
      if (lastKnownCode(order) !== FakeStatusCode.CANCELLED) return ok(order);
      return failed(failure(CourierErrorKind.DATA, 'This parcel is cancelled, so it has no label.', 'CANCELLED'));
    };
    const results = await this.#eachUnlessDown(trackingNos, (trackingNo) => trackingNo, lookUp, (error) => failed(couldNotAsk(error)));
    const printable: FakeOrder[] = [];
    const failures: Labels['failures'] = [];
    for (const { id, result } of results) {
      if (result.outcome === Outcome.OK) printable.push(result.value);
      else failures.push({ trackingNo: id, failure: result.failure });
    }
    return { file: printable.length === 0 ? null : sampleLabel(printable), failures };
  }

  actualFees(trackingNos: string[]): Promise<ParcelResult<Answer<ActualFee | null>>[]> {
    const lookUp = async (trackingNo: string): Promise<Answer<ActualFee | null>> => {
      const order = await this.#store.find(FindBy.TRACKING_NO, trackingNo);
      return order === null ? failed(unknownParcel()) : ok(actualFee(order));
    };
    return this.#eachUnlessDown(trackingNos, (trackingNo) => trackingNo, lookUp, (error) => failed(couldNotAsk(error)));
  }

  readStatusPush(request: PushRequest): Promise<PushReading> {
    return readFakePush(request, this.#pushSecret);
  }

  async moveParcel(trackingNo: string, statusCode: string): Promise<PushRequest | null> {
    const order = await this.#store.find(FindBy.TRACKING_NO, trackingNo);
    if (order === null) return null;
    const occurredAt = this.#now();
    const entry = { statusCode, occurredAt };
    await this.#store.addStatus(trackingNo, entry);
    const fee = actualFee({ ...order, history: [...order.history, entry] });
    const body: FakePushBody = {
      orderRef: order.orderRef,
      trackingNo,
      statusCode,
      occurredAt: occurredAt.toISOString(),
      feeSen: fee?.feeSen ?? null,
      billedWeightG: fee?.billedWeightG ?? null,
      expected: expectedDelivery(order),
    };
    return signedFakePush(JSON.stringify(body), this.#pushSecret);
  }

  #outage(): Promise<CourierFailure | null> {
    return this.#store.isDown().then((isDown) => (isDown ? courierDown() : null), couldNotAsk);
  }

  async #eachUnlessDown<T, R>(
    parcels: T[],
    idOf: (parcel: T) => string,
    ask: (parcel: T) => Promise<R>,
    whenStoreFails: (error: unknown) => R,
  ): Promise<ParcelResult<R | ReturnType<typeof failed>>[]> {
    const outage = await this.#outage();
    if (outage === null) return eachParcel(parcels, idOf, ask, whenStoreFails);
    return parcels.map((parcel) => ({ id: idOf(parcel), result: failed(outage) }));
  }

  #offeredSlots(): PickupSlot[] {
    const now = this.#now().getTime();
    const malaysiaMidnight = Math.floor((now + MALAYSIA_OFFSET_MS) / DAY_MS) * DAY_MS - MALAYSIA_OFFSET_MS;
    return Array.from({ length: SLOT_DAYS + 1 }, (_unused, day) => malaysiaMidnight + day * DAY_MS)
      .map((midnight) => ({ start: new Date(midnight + SLOT_START_HOUR * HOUR_MS), end: new Date(midnight + SLOT_END_HOUR * HOUR_MS) }))
      .filter((slot) => slot.start.getTime() > now)
      .slice(0, SLOT_DAYS);
  }

  async #book(order: CourierOrder): Promise<ActionResult<BookedParcel>> {
    if ((await this.#store.find(FindBy.ORDER_REF, order.orderRef)) !== null) return notSure(DUPLICATE_REF);
    const refused = refusal(order, parcelProblems(order, FAKE_LIMITS));
    if (refused !== null) return failed(refused);
    const slotOffered = this.#offeredSlots().some(
      (slot) => slot.start.getTime() === order.pickupSlot.start.getTime() && slot.end.getTime() === order.pickupSlot.end.getTime(),
    );
    if (!slotOffered) return failed(failure(CourierErrorKind.DATA, 'This pickup time is no longer available. Pick another slot.', 'SLOT_GONE'));

    const trackingNo = newTrackingNo();
    const added = await this.#store.add({
      orderRef: order.orderRef,
      trackingNo,
      recipientPostcode: order.recipient.postcode,
      weightG: order.weightG,
      billedWeightG: billedWeightG(order),
      pickupDate: malaysiaDate(order.pickupSlot.start),
      history: [{ statusCode: FakeStatusCode.PENDING_PICKUP, occurredAt: this.#now() }],
    });
    if (!added) return notSure(DUPLICATE_REF);
    if (POSTCODE_LOOKUP.get(order.recipient.postcode) === FakePostcode.REPLY_LOST) return notSure(replyLost());
    return ok({ trackingNo, feeEstimateSen: feeSen(order.weightG), trackingUrl: null });
  }

  async #cancel(trackingNo: string): Promise<ActionResult<null>> {
    const order = await this.#store.find(FindBy.TRACKING_NO, trackingNo);
    if (order === null) return failed(unknownParcel());
    const code = lastKnownCode(order);
    if (code === FakeStatusCode.CANCELLED) return ok(null);
    if (code !== FakeStatusCode.PENDING_PICKUP) {
      return failed(failure(CourierErrorKind.DATA, 'Only a parcel still waiting for pickup can be cancelled.', 'TOO_LATE'));
    }
    const cancelled = { statusCode: FakeStatusCode.CANCELLED, occurredAt: this.#now() };
    if (!(await this.#store.addStatusIfUnchanged(trackingNo, cancelled, order.history.length))) return this.#cancel(trackingNo);
    return POSTCODE_LOOKUP.get(order.recipientPostcode) === FakePostcode.REPLY_LOST ? notSure(replyLost()) : ok(null);
  }
}
