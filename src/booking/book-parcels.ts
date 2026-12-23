import { COURIER_NAMES, shownCourier, type ShownCourier } from '../courier/company-couriers';
import {
  CourierErrorKind,
  CourierStatus,
  FindBy,
  Outcome,
  type Courier,
  type CourierCode,
  type CourierFailure,
  type FoundParcel,
  type PickupSlot,
} from '../courier/courier';
import { isCollected } from '../courier/status-label';
import {
  claimDrafts,
  clearErrors,
  findDeliveryOrders,
  findLastAttempts,
  lockDeliveryOrders,
  releaseDraft,
  saveBooked,
  saveCancelled,
  saveNotBooked,
  saveNotSure,
  saveParcelDetails,
  saveProblem,
  saveUnfinished,
  type ClaimedOrder,
  type DeliveryOrderRow,
  type ParcelDetails,
} from '../db/courier-orders';
import { findCourierSettings } from '../db/courier-settings';
import { DoStatus } from '../db/schema';
import { findStatusEvents, markEventsProcessed, saveLatestStatus, saveStatusEvents } from '../db/status-events';
import { ErpFailure, type ErpDecision } from '../erp/client';
import { NOT_AVAILABLE, errorForLog } from '../routes/errors';
import { adoptOrder, latestStatus, wasCollected } from './adopt';
import { BookingOutcome, type BookingResult } from './booking-result';
import type { BookingContext } from './context';
import { orderFrom } from './order-from';
import { tellIt } from './tell-it';

/** What staff asked for: DOs without repeats, one courier and one pickup slot. Null details keep the saved ones. */
export interface BookingRequest {
  courier: ShownCourier;
  pickupSlot: PickupSlot;
  parcels: { doId: string; details: ParcelDetails | null }[];
}

interface Verdict {
  result: BookingOutcome;
  error: BookingResult['error'];
}

interface SystemFailure {
  courier: CourierCode;
  attemptId: string | null;
  message: string;
}

const CUT_OFF_AFTER_SECONDS = 5 * 60;
const NEW_ORDER_MAY_BE_HIDDEN_SECONDS = 60;

const BEING_BOOKED = 'This parcel is being booked right now. Please check again in a moment.';
const ORDER_WAS_CANCELLED = 'The courier order was cancelled. Make a new parcel.';

const nameOf = (code: CourierCode) => COURIER_NAMES[shownCourier(code)];
const notConfirmedBy = (code: CourierCode) => `${nameOf(code)} has not confirmed this order yet. Please try again.`;
const erpNotUpdated = (code: CourierCode) => `${nameOf(code)} has this order, but the ERP is not updated yet. Please try again.`;

const usesEarlierOrder = (code: CourierCode) => `${nameOf(code)} already had an earlier order for this parcel. Its pickup time and details are used.`;

const DO_IS_CANCELLED = 'This delivery order is cancelled. Make a new parcel.';
const NOTHING_SENT = 'The ERP did not answer. Nothing was sent to the courier. Please try again.';

const failedBySystem = (message: string): Verdict => ({ result: BookingOutcome.FAILED, error: { kind: CourierErrorKind.SYSTEM, message } });
const failed = (message: string): Verdict => ({ result: BookingOutcome.FAILED, error: { kind: CourierErrorKind.DATA, message } });
const notConfirmed = (message: string): Verdict => ({ result: BookingOutcome.NOT_CONFIRMED, error: { kind: CourierErrorKind.SYSTEM, message } });
const erpPending = (message: string): Verdict => ({ result: BookingOutcome.ERP_PENDING, error: { kind: CourierErrorKind.SYSTEM, message } });
const cancelled = (message: string): Verdict => ({ result: BookingOutcome.CANCELLED, error: { kind: CourierErrorKind.DATA, message } });
const BOOKED: Verdict = { result: BookingOutcome.BOOKED, error: null };

function groupByCourier(rows: DeliveryOrderRow[]): Map<CourierCode, DeliveryOrderRow[]> {
  const groups = new Map<CourierCode, DeliveryOrderRow[]>();
  for (const row of rows) {
    if (row.courier !== null) groups.set(row.courier, [...(groups.get(row.courier) ?? []), row]);
  }
  return groups;
}

class Booking {
  readonly #context: BookingContext;
  readonly #request: BookingRequest;
  readonly #doIds: string[];
  readonly #verdicts = new Map<string, Verdict>();
  readonly #notes = new Map<string, string>();
  readonly #doNumbers = new Map<string, string>();
  readonly #systemFailures: SystemFailure[] = [];

  constructor(context: BookingContext, request: BookingRequest) {
    this.#context = context;
    this.#request = request;
    this.#doIds = request.parcels.map(({ doId }) => doId);
  }

  async run(): Promise<BookingResult[]> {
    try {
      return await this.#book();
    } catch (error) {
      const deliveryOrders = this.#doIds.map((doId) => this.#doNumbers.get(doId) ?? doId);
      console.error({ event: 'booking-stopped', deliveryOrders, ...(error instanceof Error ? errorForLog(error) : { reason: 'unknown' }) });
      throw error;
    }
  }

  async #book(): Promise<BookingResult[]> {
    const locked = (await this.#openRows()).filter((row) => row.trackingNo === null && row.courierOrderRef !== null);
    await Promise.all([...groupByCourier(locked)].map(([code, rows]) => this.#settle(code, rows)));

    const untracked = (await this.#openRows()).filter(({ trackingNo }) => trackingNo === null);
    for (const row of untracked) {
      if (row.doStatus === DoStatus.CANCELLED) this.#verdicts.set(row.id, cancelled(DO_IS_CANCELLED));
      else if (row.doStatus !== DoStatus.DRAFT) this.#verdicts.set(row.id, failed('This delivery order is no longer a draft, so it cannot be booked.'));
      else if (row.courierOrderRef !== null) this.#verdicts.set(row.id, notConfirmed(BEING_BOOKED));
    }
    const drafts = untracked.filter(({ id }) => !this.#verdicts.has(id));
    if (drafts.length > 0) await this.#send(drafts);

    await Promise.all([this.#finish((await this.#openRows()).filter(({ trackingNo }) => trackingNo !== null)), this.#tellIt()]);
    return this.#results();
  }

  async #openRows(): Promise<DeliveryOrderRow[]> {
    const { inCompany, companyId } = this.#context;
    const rows = await inCompany((db) => findDeliveryOrders(db, companyId, this.#doIds));
    for (const { id, doNumber } of rows) this.#doNumbers.set(id, doNumber);
    return rows.filter(({ id }) => !this.#verdicts.has(id));
  }

  async #adopt(doId: string, courier: CourierCode, found: FoundParcel): Promise<void> {
    const { inCompany, companyId } = this.#context;
    const isEarlier = await inCompany((db) => adoptOrder(db, companyId, { doId, courier, found, erpNotUpdated: erpNotUpdated(courier) }));
    if (isEarlier) this.#notes.set(doId, usesEarlierOrder(courier));
  }

  async #settle(code: CourierCode, rows: DeliveryOrderRow[]): Promise<void> {
    const { inCompany, companyId, couriers } = this.#context;
    const ids = rows.map(({ id }) => id);
    const attempts = await inCompany((db) => findLastAttempts(db, companyId, ids));
    const idOfRef = new Map(rows.map((row) => [row.courierOrderRef ?? '', row.id]));
    const answers = (await couriers.withCode(code)?.findOrders(FindBy.ORDER_REF, [...idOfRef.keys()])) ?? [];
    const foundOf = new Map(answers.map(({ id: ref, result }) => [idOfRef.get(ref), result]));
    for (const doId of ids) {
      const found = foundOf.get(doId);
      const attempt = attempts.get(doId);
      if (found?.outcome !== Outcome.OK) {
        if (found?.failure.kind === CourierErrorKind.SYSTEM) this.#systemFailures.push({ courier: code, attemptId: attempt?.id ?? null, message: found.failure.message });
        this.#verdicts.set(doId, notConfirmed(notConfirmedBy(code)));
      } else if (found.value !== null) {
        await this.#adopt(doId, code, found.value);
      } else if (attempt?.isRunning === true && attempt.ageSeconds < CUT_OFF_AFTER_SECONDS) {
        this.#verdicts.set(doId, notConfirmed(BEING_BOOKED));
      } else if (attempt?.isRunning === false && attempt.secondsSinceAnswer < NEW_ORDER_MAY_BE_HIDDEN_SECONDS) {
        this.#verdicts.set(doId, notConfirmed(notConfirmedBy(code)));
      } else {
        await inCompany((db) => releaseDraft(db, companyId, doId, attempt?.id ?? null));
      }
    }
  }

  async #send(drafts: DeliveryOrderRow[]): Promise<void> {
    const { inCompany, companyId, erp, userId, couriers } = this.#context;
    const { pickupSlot, parcels } = this.#request;
    const courier = couriers.forNewOrders(this.#request.courier);
    if (courier === null) {
      for (const { id } of drafts) this.#verdicts.set(id, failedBySystem(NOT_AVAILABLE));
      return;
    }
    const contents = await erp.parcelContents(drafts.map(({ id }) => id));
    if (!contents.ok) {
      const message = contents.failure === ErpFailure.REFUSED ? NOT_AVAILABLE : NOTHING_SENT;
      for (const { id } of drafts) {
        await inCompany((db) => saveProblem(db, companyId, id, { kind: CourierErrorKind.SYSTEM, message }));
        this.#verdicts.set(id, failedBySystem(message));
      }
      return;
    }
    const detailsOf = new Map(parcels.map(({ doId, details }) => [doId, details]));

    const { claimed, refused } = await inCompany(async (db) => {
      await lockDeliveryOrders(
        db,
        companyId,
        drafts.map(({ id }) => id),
      );
      const settings = new Map((await findCourierSettings(db, companyId)).map((row) => [row.warehouseId, row]));
      const givenDetails = drafts.flatMap(({ id }) => {
        const details = detailsOf.get(id) ?? null;
        return details === null ? [] : [{ id, details }];
      });
      await Promise.all(givenDetails.map(({ id, details }) => saveParcelDetails(db, companyId, id, courier.code, details)));
      const shippable: string[] = [];
      const problems: { doId: string; problem: string }[] = [];
      for (const { id } of drafts) {
        const content = contents.value.get(id);
        if (content === undefined) problems.push({ doId: id, problem: 'The ERP does not have this delivery order.' });
        else if (content.cannotShip !== null) problems.push({ doId: id, problem: content.cannotShip });
        else shippable.push(id);
      }
      const claim = await claimDrafts(db, {
        companyId,
        doIds: shippable,
        courier: courier.code,
        pickupSlot,
        attemptedBy: userId,
        orderFor: (row) => orderFrom(row, { items: contents.value.get(row.id)?.items ?? [], settings, pickupSlot, limits: courier.limits }),
      });
      const allProblems = [...problems, ...claim.refused];
      await Promise.all(allProblems.map(({ doId, problem }) => saveProblem(db, companyId, doId, { kind: CourierErrorKind.DATA, message: problem })));
      return { claimed: claim.claimed, refused: allProblems };
    });

    for (const { doId, problem } of refused) this.#verdicts.set(doId, failed(problem));
    const taken = new Set([...claimed, ...refused].map(({ doId }) => doId));
    for (const { id } of drafts) if (!taken.has(id)) this.#verdicts.set(id, notConfirmed(BEING_BOOKED));
    await this.#createOrders(courier, claimed);
  }

  async #createOrders(courier: Courier, claimed: ClaimedOrder[]): Promise<void> {
    const { inCompany, companyId } = this.#context;
    if (claimed.length === 0) return;
    const answers = new Map((await courier.createOrders(claimed.map(({ order }) => order))).map(({ id, result }) => [id, result]));
    const unsure = claimed.filter(({ order }) => answers.get(order.orderRef)?.outcome === Outcome.NOT_SURE).map(({ order }) => order.orderRef);
    const lookups = unsure.length === 0 ? [] : await courier.findOrders(FindBy.ORDER_REF, unsure);
    const foundOf = new Map(lookups.map(({ id, result }) => [id, result.outcome === Outcome.OK ? result.value : null]));

    const { code } = courier;
    const foundLater: { claim: ClaimedOrder; found: FoundParcel }[] = [];
    await inCompany(async (db) => {
      const save = async (claim: ClaimedOrder) => {
        const { doId, attemptId, order } = claim;
        const answer = answers.get(order.orderRef);
        const found = foundOf.get(order.orderRef) ?? null;
        if (answer?.outcome === Outcome.OK) {
          const now = new Date();
          const booked = { ...answer.value, status: CourierStatus.BOOKED, statusCode: null, statusAt: now, bookedAt: now };
          await saveBooked(db, companyId, { doId, attemptId, order: booked, reply: answer.value, erpNotUpdated: erpNotUpdated(code), sent: null });
        } else if (found !== null) {
          foundLater.push({ claim, found });
        } else if (answer?.outcome === Outcome.FAILED) {
          const { failure } = answer;
          await saveNotBooked(db, companyId, { doId, attemptId, failure });
          if (failure.kind === CourierErrorKind.SYSTEM) this.#systemFailures.push({ courier: code, attemptId, message: failure.message });
          this.#verdicts.set(doId, { result: BookingOutcome.FAILED, error: { kind: failure.kind, message: failure.message } });
        } else {
          const messageForStaff = notConfirmedBy(code);
          const failure: CourierFailure = answer?.failure ?? { kind: CourierErrorKind.SYSTEM, message: 'The courier left this order out of its answer.', rawCode: null, rawReply: null };
          await saveNotSure(db, companyId, { doId, attemptId, failure, messageForStaff });
          this.#systemFailures.push({ courier: code, attemptId, message: failure.message });
          this.#verdicts.set(doId, notConfirmed(messageForStaff));
        }
      };
      await Promise.all(claimed.map(save));
    });
    for (const { claim, found } of foundLater) await this.#adopt(claim.doId, code, found);
  }

  async #finish(rows: DeliveryOrderRow[]): Promise<void> {
    const { inCompany, companyId, erp } = this.#context;
    const toCancel: { row: DeliveryOrderRow; reason: string }[] = [];
    const toConfirm: DeliveryOrderRow[] = [];
    const toShip: DeliveryOrderRow[] = [];
    for (const row of rows) {
      const needsErp = row.doStatus === DoStatus.DRAFT || row.lastErrorKind !== null;
      if (row.courierStatus === CourierStatus.CANCELLED) toCancel.push({ row, reason: row.cancelReason ?? ORDER_WAS_CANCELLED });
      else if (row.doStatus === DoStatus.CANCELLED) toCancel.push({ row, reason: DO_IS_CANCELLED });
      else if (!needsErp) this.#verdicts.set(row.id, BOOKED);
      else if (row.courier !== null && isCollected(row.courier, row.courierStatus, row.courierStatusCode)) toShip.push(row);
      else toConfirm.push(row);
    }
    await this.#ship(toShip);
    if (toConfirm.length > 0) {
      const answer = await erp.confirmDos(toConfirm.map(({ id }) => id));
      const confirmed: string[] = [];
      for (const row of toConfirm) {
        const refusal = answer.ok ? answer.value.get(row.id) : undefined;
        if (refusal === null) confirmed.push(row.id);
        else if (refusal !== undefined) toCancel.push({ row, reason: refusal });
        else await this.#leaveUnfinished(row);
      }
      if (confirmed.length > 0) await inCompany((db) => clearErrors(db, companyId, confirmed));
      for (const id of confirmed) this.#verdicts.set(id, BOOKED);
    }
    await this.#cancel(toCancel);
  }

  async #ship(rows: DeliveryOrderRow[]): Promise<void> {
    if (rows.length === 0) return;
    const { inCompany, companyId } = this.#context;
    const ids = rows.map(({ id }) => id);
    const events = await inCompany((db) => findStatusEvents(db, companyId, ids));
    for (const row of rows) {
      const ofParcel = events.filter(({ deliveryOrderId, trackingNo }) => deliveryOrderId === row.id && trackingNo === row.trackingNo);
      const now = row.courierStatusAt ?? new Date();
      const pickedUpAt = ofParcel.find(({ courier, status, statusCode }) => isCollected(courier, status, statusCode))?.occurredAt ?? now;
      const deliveredAt = ofParcel.find(({ status }) => status === CourierStatus.DELIVERED)?.occurredAt ?? null;
      const answer = await this.#tellErpOfShipping(row.id, pickedUpAt, deliveredAt);
      if (answer.ok) {
        await inCompany(async (db) => {
          await clearErrors(db, companyId, [row.id]);
          await markEventsProcessed(db, companyId, row.id);
        });
        this.#verdicts.set(row.id, BOOKED);
      } else if (answer.failure === ErpFailure.DECLINED && row.courier !== null) {
        await this.#leaveUnfinished(row, `${nameOf(row.courier)} has collected this parcel, but the ERP did not accept that. ${answer.message}`);
      } else {
        await this.#leaveUnfinished(row);
      }
    }
  }

  async #tellErpOfShipping(doId: string, pickedUpAt: Date, deliveredAt: Date | null): Promise<ErpDecision<true>> {
    const { erp } = this.#context;
    const pickedUp = await erp.markPickedUp(doId, pickedUpAt);
    return pickedUp.ok && deliveredAt !== null ? erp.markDelivered(doId, deliveredAt) : pickedUp;
  }

  async #leaveUnfinished(row: DeliveryOrderRow, message = row.courier === null ? '' : erpNotUpdated(row.courier)): Promise<void> {
    const { inCompany, companyId } = this.#context;
    await inCompany((db) => saveUnfinished(db, companyId, [row.id], message));
    this.#verdicts.set(row.id, erpPending(message));
  }

  async #cancelAtCourier(code: CourierCode, rows: DeliveryOrderRow[]): Promise<Map<string, string>> {
    const { inCompany, companyId, couriers } = this.#context;
    const courier = couriers.withCode(code);
    const numbers = rows.map(({ trackingNo }) => trackingNo ?? '');
    const answers = new Map((await courier?.cancelOrders(numbers))?.map(({ id, result }) => [id, result]) ?? []);
    const notDone = rows.filter(({ trackingNo }) => answers.get(trackingNo ?? '')?.outcome !== Outcome.OK);
    if (notDone.length === 0) return new Map();
    const lookups = (await courier?.findOrders(FindBy.TRACKING_NO, notDone.map(({ trackingNo }) => trackingNo ?? ''))) ?? [];
    const foundOf = new Map(lookups.map(({ id, result }) => [id, result.outcome === Outcome.OK ? result.value : null]));
    const problems = new Map<string, string>();
    for (const row of notDone) {
      const answer = answers.get(row.trackingNo ?? '');
      const found = foundOf.get(row.trackingNo ?? '') ?? null;
      problems.set(row.id, answer?.outcome === Outcome.FAILED ? `${nameOf(code)} could not cancel its order. ${answer.failure.message}` : `${nameOf(code)} could not cancel its order yet. Please try again.`);
      if (found === null || !wasCollected(code, found)) continue;
      await inCompany(async (db) => {
        await saveLatestStatus(db, companyId, row.id, latestStatus(found));
        await saveStatusEvents(db, companyId, { doId: row.id, courier: code, trackingNo: found.trackingNo, history: found.history, needsErp: true });
      });
    }
    return problems;
  }

  async #cancel(toCancel: { row: DeliveryOrderRow; reason: string }[]): Promise<void> {
    if (toCancel.length === 0) return;
    const { inCompany, companyId, userId, erp } = this.#context;
    const live = toCancel.filter(({ row }) => row.courierStatus !== CourierStatus.CANCELLED).map(({ row }) => row);
    const groups = await Promise.all([...groupByCourier(live)].map(([code, rows]) => this.#cancelAtCourier(code, rows)));
    const problemOf = new Map(groups.flatMap((group) => [...group]));
    const current = new Map((await this.#openRows()).map((row) => [row.id, row]));
    const collected: DeliveryOrderRow[] = [];
    for (const { row, reason } of toCancel) {
      const problem = problemOf.get(row.id);
      if (problem !== undefined) {
        const now = current.get(row.id) ?? row;
        const isGone = now.courier !== null && isCollected(now.courier, now.courierStatus, now.courierStatusCode);
        if (isGone && row.doStatus !== DoStatus.CANCELLED) collected.push(now);
        else if (isGone) await this.#leaveUnfinished(row, 'This delivery order is cancelled, but the courier has already collected the parcel. Please contact the courier.');
        else await this.#leaveUnfinished(row, `${reason} ${problem}`);
        continue;
      }
      if (row.courierStatus !== CourierStatus.CANCELLED) await inCompany((db) => saveCancelled(db, companyId, { doId: row.id, by: userId, reason }));
      if (row.doStatus !== DoStatus.CANCELLED && !(await erp.cancelDo(row.id, reason)).ok) {
        await this.#leaveUnfinished(row, `${reason} The courier order is cancelled, but the ERP is not updated yet. Please try again.`);
        continue;
      }
      await inCompany((db) => clearErrors(db, companyId, [row.id]));
      this.#verdicts.set(row.id, cancelled(reason));
    }
    await this.#ship(collected);
  }

  async #tellIt(): Promise<void> {
    const [first] = this.#systemFailures;
    if (first === undefined) return;
    const attemptIds = this.#systemFailures.flatMap(({ attemptId }) => (attemptId === null ? [] : [attemptId]));
    await tellIt(this.#context, { courier: first.courier, reason: first.message, attemptIds });
  }

  async #results(): Promise<BookingResult[]> {
    const { inCompany, companyId } = this.#context;
    const rows = new Map((await inCompany((db) => findDeliveryOrders(db, companyId, this.#doIds))).map((row) => [row.id, row]));
    return this.#doIds.map((doId) => {
      const row = rows.get(doId);
      const verdict = this.#verdicts.get(doId) ?? failed('This delivery order was not found.');
      return { doId, doNumber: row?.doNumber ?? null, trackingNo: row?.trackingNo ?? null, feeEstimateSen: row?.feeEstimateSen ?? null, note: this.#notes.get(doId) ?? null, ...verdict };
    });
  }
}

/**
 * Books each DO at the courier and has the ERP confirm it (D24). It carries on where an earlier try stopped, so it is safe to repeat.
 * An order the courier already has is finished even when the courier is switched off for new orders.
 */
export function bookParcels(context: BookingContext, request: BookingRequest): Promise<BookingResult[]> {
  return new Booking(context, request).run();
}
