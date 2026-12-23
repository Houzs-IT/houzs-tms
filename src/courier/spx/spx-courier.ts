import {
  CourierCode,
  CourierStatus,
  FindBy,
  Outcome,
  type ActionResult,
  type ActualFee,
  type Answer,
  type BookedParcel,
  type Courier,
  type CourierFailure,
  type CourierOrder,
  type FoundParcel,
  type Labels,
  type ParcelResult,
  type ParcelToShip,
  type PickupSlot,
  type PushReading,
  type PushRequest,
} from '../courier';
import { isRecord, recordsIn, textOf, type JsonRecord } from '../json';
import { parcelProblems } from '../parcel-problems';
import { SpxClient, type SpxAccount, type SpxReply } from './client';
import { SpxErrorCode, dataFailure, refusalFrom, systemFailure, type SpxRefusal } from './errors';
import { SPX_BATCH_SIZE, SPX_LABEL_BATCH_SIZE, SPX_LIMITS } from './limits';
import { actualFeeFrom, feeCheckFields, feeEstimateFrom, foundParcelFrom, orderFields, slotsFrom, type SpxSlot } from './orders';
import { readSpxPush } from './push';
import { SPX_STATUSES } from './statuses';

const PDF_START = '%PDF-';

const SLOT_GONE = dataFailure('This pickup time is no longer available. Pick another slot.');
const DUPLICATE_REF = systemFailure('The courier already has an order with this reference.', null);
const TOO_MANY_LABELS = dataFailure(`SPX prints at most ${String(SPX_LABEL_BATCH_SIZE)} labels at a time. Print this one in the next batch.`);

const ok = <T>(value: T): { outcome: Outcome.OK; value: T } => ({ outcome: Outcome.OK, value });

const failed = (failure: CourierFailure): { outcome: Outcome.FAILED; failure: CourierFailure } => ({ outcome: Outcome.FAILED, failure });

const notSure = (failure: CourierFailure): { outcome: Outcome.NOT_SURE; failure: CourierFailure } => ({ outcome: Outcome.NOT_SURE, failure });

const notDone = ({ failure, mayHaveHappened }: SpxRefusal) => (mayHaveHappened ? notSure(failure) : failed(failure));

const unreadable = (rawReply: unknown) => systemFailure("SPX's answer could not be read.", rawReply);

const listIn = (reply: SpxReply, field: string): unknown => (isRecord(reply.data) ? reply.data[field] : null);

const keyedBy = (field: string, entries: JsonRecord[]) => new Map(entries.map((entry) => [textOf(entry[field]), entry]));

function chunksOf<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_unused, index) => items.slice(index * size, (index + 1) * size));
}

type SpxAnswer = { entry: JsonRecord } | { refusal: SpxRefusal };

function answersById(reply: SpxReply, ids: string[], field: string): Map<string, SpxAnswer> {
  const done = keyedBy(field, recordsIn(listIn(reply, 'orders')));
  const refused = keyedBy(field, recordsIn(listIn(reply, 'fail_list')));
  return new Map(
    ids.map((id): [string, SpxAnswer] => {
      const entry = done.get(id);
      if (entry !== undefined) return [id, { entry }];
      const refusal = refused.get(id);
      return [id, { refusal: refusal === undefined ? reply.leftOut : refusalFrom(refusal) }];
    }),
  );
}

/**
 * The real SPX courier for Malaysia, written from SPX's public API pages (D24).
 *
 * A create or cancel that SPX refused is looked up before it is called FAILED, so FAILED always means SPX does not have it.
 */
export class SpxCourier implements Courier {
  readonly code = CourierCode.SPX;
  readonly limits = SPX_LIMITS;
  readonly statuses = SPX_STATUSES;
  readonly #account: SpxAccount;
  readonly #client: SpxClient;
  readonly #now: () => Date;

  constructor(options: { account: SpxAccount; fetch: typeof fetch; now: () => Date }) {
    this.#account = options.account;
    this.#client = new SpxClient(options);
    this.#now = options.now;
  }

  async pickupSlots(): Promise<Answer<PickupSlot[]>> {
    const offered = await this.#offeredSlots();
    return offered.outcome === Outcome.OK ? ok(offered.value.map(({ start, end }) => ({ start, end }))) : offered;
  }

  estimateFees(parcels: ParcelToShip[]): Promise<ParcelResult<Answer<number>>[]> {
    return Promise.all(parcels.map(async (parcel) => ({ id: parcel.orderRef, result: await this.#estimateFee(parcel) })));
  }

  async createOrders(orders: CourierOrder[]): Promise<ParcelResult<ActionResult<BookedParcel>>[]> {
    if (orders.length === 0) return [];
    const firstWithRef = new Map(orders.toReversed().map((order) => [order.orderRef, order]));
    const offered = await this.#offeredSlots();
    const results = new Map<string, ActionResult<BookedParcel>>();
    const ready: { ref: string; fields: JsonRecord }[] = [];
    for (const [ref, order] of firstWithRef) {
      const problems = parcelProblems(order, SPX_LIMITS);
      if (problems.length > 0) results.set(ref, failed(dataFailure(problems.join(' '))));
      else if (offered.outcome === Outcome.FAILED) results.set(ref, offered);
      else {
        const { start, end } = order.pickupSlot;
        const slot = offered.value.find((one) => one.start.getTime() === start.getTime() && one.end.getTime() === end.getTime());
        if (slot === undefined) results.set(ref, failed(SLOT_GONE));
        else ready.push({ ref, fields: orderFields(order, slot) });
      }
    }
    const sent = await Promise.all(chunksOf(ready, SPX_BATCH_SIZE).map((batch) => this.#sendOrders(batch)));
    for (const [ref, result] of sent.flat()) results.set(ref, result);
    await this.#confirmFailedCreates(results);
    return orders.map((order) => {
      const result = firstWithRef.get(order.orderRef) === order ? results.get(order.orderRef) : undefined;
      if (result === undefined) return { id: order.orderRef, result: notSure(DUPLICATE_REF) };
      firstWithRef.delete(order.orderRef);
      return { id: order.orderRef, result };
    });
  }

  async findOrders(by: FindBy, ids: string[]): Promise<ParcelResult<Answer<FoundParcel | null>>[]> {
    const [list, field] = by === FindBy.ORDER_REF ? ['order_id_list', 'order_id'] : ['tracking_no_list', 'tracking_no'];
    const answers = await this.#askInBatches('batch_search_order', list, field, ids);
    return ids.map((id) => {
      const answer = answers.get(id);
      if (answer === undefined) return { id, result: failed(unreadable(null)) };
      if ('refusal' in answer) {
        const { failure } = answer.refusal;
        return { id, result: failure.rawCode === SpxErrorCode.NOT_FOUND ? ok(null) : failed(failure) };
      }
      const parcel = foundParcelFrom(answer.entry, this.#now());
      return { id, result: parcel === null ? failed(unreadable({ status_code: answer.entry['status_code'] })) : ok(parcel) };
    });
  }

  async cancelOrders(trackingNos: string[]): Promise<ParcelResult<ActionResult<null>>[]> {
    const batches = chunksOf([...new Set(trackingNos)], SPX_BATCH_SIZE).map(async (batch) => {
      const reply = await this.#client.post('batch_cancel_order', { tracking_no_list: batch });
      const cancelled = listIn(reply, 'tracking_no_list');
      const refused = keyedBy('tracking_no', recordsIn(listIn(reply, 'fail_list')));
      return batch.map((trackingNo): [string, ActionResult<null>] => {
        if (Array.isArray(cancelled) && cancelled.includes(trackingNo)) return [trackingNo, ok(null)];
        const refusal = refused.get(trackingNo);
        return [trackingNo, notDone(refusal === undefined ? reply.leftOut : refusalFrom(refusal))];
      });
    });
    const results = new Map((await Promise.all(batches)).flat());
    await this.#confirmFailedCancels(results);
    return trackingNos.map((id) => ({ id, result: results.get(id) ?? notSure(unreadable(null)) }));
  }

  async labels(trackingNos: string[]): Promise<Labels> {
    const wanted = [...new Set(trackingNos)];
    const batch = wanted.slice(0, SPX_LABEL_BATCH_SIZE);
    const failures = wanted.slice(SPX_LABEL_BATCH_SIZE).map((trackingNo) => ({ trackingNo, failure: TOO_MANY_LABELS }));
    if (batch.length === 0) return { file: null, failures };
    const reply = await this.#client.post('batch_get_shipping_label', { tracking_no_list: batch });
    const refused = keyedBy('tracking_no', recordsIn(listIn(reply, 'fail_list')));
    const refusals = batch.flatMap((trackingNo) => {
      const refusal = refused.get(trackingNo);
      return refusal === undefined ? [] : [{ trackingNo, failure: refusalFrom(refusal).failure }];
    });
    const printable = batch.filter((trackingNo) => !refused.has(trackingNo));
    if (printable.length === 0) return { file: null, failures: [...refusals, ...failures] };
    const file = await this.#labelFile(reply);
    const missing = 'failure' in file ? printable.map((trackingNo) => ({ trackingNo, failure: file.failure })) : [];
    return { file: 'failure' in file ? null : file, failures: [...missing, ...refusals, ...failures] };
  }

  async actualFees(trackingNos: string[]): Promise<ParcelResult<Answer<ActualFee | null>>[]> {
    const answers = await this.#askInBatches('batch_get_asf', 'tracking_no_list', 'tracking_no', trackingNos);
    const withoutFee = [...answers].flatMap(([id, answer]) =>
      'refusal' in answer && answer.refusal.failure.rawCode === SpxErrorCode.NO_ACTUAL_FEE ? [id] : [],
    );
    const parcels = new Map((await this.findOrders(FindBy.TRACKING_NO, withoutFee)).map(({ id, result }) => [id, result]));
    return trackingNos.map((id) => {
      const answer = answers.get(id);
      if (answer === undefined) return { id, result: failed(unreadable(null)) };
      if ('entry' in answer) return { id, result: ok(this.#chargedFee(answer.entry)) };
      const parcel = parcels.get(id);
      if (parcel?.outcome !== Outcome.OK) return { id, result: failed(answer.refusal.failure) };
      if (parcel.value === null) return { id, result: failed(dataFailure('SPX has no parcel with this number.')) };
      const status = parcel.value.history.at(-1)?.status;
      const isBeforePickup = status === CourierStatus.BOOKED || status === CourierStatus.CANCELLED;
      return { id, result: isBeforePickup ? ok(null) : failed(answer.refusal.failure) };
    });
  }

  readStatusPush(request: PushRequest): Promise<PushReading> {
    return readSpxPush(request, this.#account);
  }

  async #offeredSlots(): Promise<Answer<SpxSlot[]>> {
    const reply = await this.#client.post('get_pickup_time', { service_type: 1 });
    if (reply.data === null || reply.data === undefined || reply.leftOut.failure.rawCode !== null) return failed(reply.leftOut.failure);
    const slots = slotsFrom(reply.data);
    return slots === null ? failed(unreadable(reply.data)) : ok(slots);
  }

  // shortcut: one request per parcel because SPX documents no order id in this request, batch once a real reply is seen to echo it
  async #estimateFee(parcel: ParcelToShip): Promise<Answer<number>> {
    const problems = parcelProblems(parcel, SPX_LIMITS);
    if (problems.length > 0) return failed(dataFailure(problems.join(' ')));
    const reply = await this.#client.post('batch_check_order', { orders: [feeCheckFields(parcel)] });
    const [refused] = recordsIn(listIn(reply, 'fail_list'));
    if (refused !== undefined) return failed(refusalFrom(refused).failure);
    const [order] = recordsIn(listIn(reply, 'orders'));
    if (order === undefined) return failed(reply.leftOut.failure);
    const fee = feeEstimateFrom(order);
    return fee === null ? failed(unreadable(order)) : ok(fee);
  }

  async #sendOrders(batch: { ref: string; fields: JsonRecord }[]): Promise<[string, ActionResult<BookedParcel>][]> {
    const reply = await this.#client.post('batch_create_order', { orders: batch.map(({ fields }) => fields) });
    if (batch.length > 1 && reply.leftOut.failure.rawCode === SpxErrorCode.BAD_PARAMETER) {
      return (await Promise.all(batch.map((order) => this.#sendOrders([order])))).flat();
    }
    const answers = answersById(
      reply,
      batch.map(({ ref }) => ref),
      'order_id',
    );
    return [...answers].map(([ref, answer]) => {
      if ('refusal' in answer) return [ref, notDone(answer.refusal)];
      const trackingNo = textOf(answer.entry['tracking_no']);
      const feeEstimateSen = feeEstimateFrom(answer.entry);
      if (trackingNo === null || feeEstimateSen === null) return [ref, notSure(unreadable(answer.entry))];
      return [ref, ok({ trackingNo, feeEstimateSen })];
    });
  }

  async #confirmFailedCreates(results: Map<string, ActionResult<BookedParcel>>): Promise<void> {
    const refs = [...results].flatMap(([ref, result]) => (result.outcome === Outcome.FAILED ? [ref] : []));
    for (const { id, result: found } of await this.findOrders(FindBy.ORDER_REF, refs)) {
      const result = results.get(id);
      if (result?.outcome !== Outcome.FAILED) continue;
      if (found.outcome === Outcome.FAILED) results.set(id, notSure(result.failure));
      else if (found.value !== null) results.set(id, notSure(DUPLICATE_REF));
    }
  }

  async #confirmFailedCancels(results: Map<string, ActionResult<null>>): Promise<void> {
    const trackingNos = [...results].flatMap(([trackingNo, result]) => (result.outcome === Outcome.FAILED ? [trackingNo] : []));
    for (const { id, result: found } of await this.findOrders(FindBy.TRACKING_NO, trackingNos)) {
      const result = results.get(id);
      if (result?.outcome !== Outcome.FAILED) continue;
      if (found.outcome === Outcome.FAILED) results.set(id, notSure(result.failure));
      else if (found.value === null) results.set(id, failed(dataFailure('SPX has no parcel with this number.')));
      else if (found.value.history.at(-1)?.status === CourierStatus.CANCELLED) results.set(id, ok(null));
    }
  }

  async #askInBatches(action: string, list: string, field: string, ids: string[]) {
    const batches = chunksOf([...new Set(ids)], SPX_BATCH_SIZE).map(async (batch) => [
      ...answersById(await this.#client.post(action, { [list]: batch }), batch, field),
    ]);
    return new Map((await Promise.all(batches)).flat());
  }

  async #labelFile(reply: SpxReply): Promise<Labels['file'] & {} | { failure: CourierFailure }> {
    const link = textOf(listIn(reply, 'awb_link'));
    if (link === null) return { failure: reply.leftOut.failure };
    const download = await this.#client.download(link);
    if ('error' in download) return { failure: systemFailure('The label file could not be fetched from SPX. Try again.', download.error) };
    const isPdf = new TextDecoder().decode(download.bytes.slice(0, PDF_START.length)) === PDF_START;
    if (!isPdf) return { failure: systemFailure('SPX sent something that is not a label file.', null) };
    return { contentType: 'application/pdf', bytes: download.bytes };
  }

  #chargedFee(order: JsonRecord): ActualFee | null {
    const fees = isRecord(order['fee_info']) ? order['fee_info'] : {};
    const parcel = isRecord(order['parcel_info']) ? order['parcel_info'] : {};
    return actualFeeFrom(fees['actual_shipping_fee'], parcel['chargeable_weight']);
  }
}
