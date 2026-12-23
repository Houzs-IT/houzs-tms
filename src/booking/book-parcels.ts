import { COURIER_NAMES, shownCourier, type CompanyCouriers } from '../courier/company-couriers';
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
import type { InCompany } from '../db/client';
import {
  claimDrafts,
  clearErrors,
  findDeliveryOrders,
  findLastAttempts,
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
  type ExistingOrder,
  type ParcelDetails,
} from '../db/courier-orders';
import { findCourierSettings } from '../db/courier-settings';
import { DoStatus } from '../db/schema';
import type { ErpAnswer, ErpClient } from '../erp/client';
import { orderFrom } from './order-from';
import { tellIt } from './tell-it';

/** How booking one DO ended, as `contracts/tms.openapi.json` explains it. */
export enum BookingOutcome {
  BOOKED = 'BOOKED',
  FAILED = 'FAILED',
  NOT_CONFIRMED = 'NOT_CONFIRMED',
  ERP_PENDING = 'ERP_PENDING',
  CANCELLED = 'CANCELLED',
}

/** The result of one DO. `error` is null only when it is booked. */
export interface BookingResult {
  doId: string;
  doNumber: string | null;
  result: BookingOutcome;
  trackingNo: string | null;
  feeEstimateSen: number | null;
  error: { kind: CourierErrorKind; message: string } | null;
}

/** Who books, and what a booking needs. */
export interface BookingContext {
  companyId: number;
  userId: number;
  inCompany: InCompany;
  erp: ErpClient;
  couriers: CompanyCouriers;
}

/** What staff asked for: DOs without repeats, one courier and one pickup slot. Null details keep the saved ones. */
export interface BookingRequest {
  courier: Courier;
  pickupSlot: PickupSlot;
  parcels: { doId: string; details: ParcelDetails | null }[];
}

interface Verdict {
  result: BookingOutcome;
  error: BookingResult['error'];
}

const CUT_OFF_AFTER_SECONDS = 5 * 60;
const NEW_ORDER_MAY_BE_HIDDEN_SECONDS = 60;

const BEING_BOOKED = 'This parcel is being booked right now. Please check again in a moment.';
const ORDER_WAS_CANCELLED = 'The courier order was cancelled. Make a new parcel.';

const nameOf = (code: CourierCode) => COURIER_NAMES[shownCourier(code)];
const notConfirmedBy = (code: CourierCode) => `${nameOf(code)} has not confirmed this order yet. Please try again.`;
const erpNotUpdated = (code: CourierCode) => `${nameOf(code)} has this order, but the ERP is not updated yet. Please try again.`;

const failed = (message: string): Verdict => ({ result: BookingOutcome.FAILED, error: { kind: CourierErrorKind.DATA, message } });
const notConfirmed = (message: string): Verdict => ({ result: BookingOutcome.NOT_CONFIRMED, error: { kind: CourierErrorKind.SYSTEM, message } });
const erpPending = (message: string): Verdict => ({ result: BookingOutcome.ERP_PENDING, error: { kind: CourierErrorKind.SYSTEM, message } });
const cancelled = (message: string): Verdict => ({ result: BookingOutcome.CANCELLED, error: { kind: CourierErrorKind.DATA, message } });
const BOOKED: Verdict = { result: BookingOutcome.BOOKED, error: null };

function existingOrder({ trackingNo, history }: FoundParcel): ExistingOrder {
  const now = new Date();
  const last = history.at(-1);
  return {
    trackingNo,
    status: last?.status ?? CourierStatus.BOOKED,
    statusCode: last?.statusCode ?? null,
    statusAt: last?.occurredAt ?? now,
    bookedAt: history[0]?.occurredAt ?? now,
    feeEstimateSen: null,
  };
}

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

  constructor(context: BookingContext, request: BookingRequest) {
    this.#context = context;
    this.#request = request;
    this.#doIds = request.parcels.map(({ doId }) => doId);
  }

  async run(): Promise<ErpAnswer<BookingResult[]>> {
    const locked = (await this.#openRows()).filter((row) => row.doStatus === DoStatus.DRAFT && row.trackingNo === null && row.courierOrderRef !== null);
    await Promise.all([...groupByCourier(locked)].map(([code, rows]) => this.#settle(code, rows)));

    const untracked = (await this.#openRows()).filter(({ trackingNo }) => trackingNo === null);
    for (const row of untracked) {
      if (row.doStatus === DoStatus.CANCELLED) this.#verdicts.set(row.id, cancelled('This delivery order is cancelled. Make a new parcel.'));
      else if (row.doStatus !== DoStatus.DRAFT) this.#verdicts.set(row.id, failed('This delivery order is no longer a draft, so it cannot be booked.'));
      else if (row.courierOrderRef !== null) this.#verdicts.set(row.id, notConfirmed(BEING_BOOKED));
    }
    const drafts = untracked.filter(({ id }) => !this.#verdicts.has(id));
    const systemFailures = drafts.length === 0 ? [] : await this.#send(drafts);
    if (!Array.isArray(systemFailures)) return systemFailures;

    await Promise.all([this.#finish((await this.#openRows()).filter(({ trackingNo }) => trackingNo !== null)), this.#tellIt(systemFailures)]);
    return { ok: true, value: await this.#results() };
  }

  async #openRows(): Promise<DeliveryOrderRow[]> {
    const { inCompany, companyId } = this.#context;
    const rows = await inCompany((db) => findDeliveryOrders(db, companyId, this.#doIds));
    return rows.filter(({ id }) => !this.#verdicts.has(id));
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
        this.#verdicts.set(doId, notConfirmed(notConfirmedBy(code)));
      } else if (found.value !== null) {
        const order = existingOrder(found.value);
        await inCompany((db) => saveBooked(db, companyId, { doId, attemptId: attempt?.id ?? null, order, reply: null }));
      } else if (attempt?.isRunning === true && attempt.ageSeconds < CUT_OFF_AFTER_SECONDS) {
        this.#verdicts.set(doId, notConfirmed(BEING_BOOKED));
      } else if (attempt !== undefined && attempt.ageSeconds < NEW_ORDER_MAY_BE_HIDDEN_SECONDS) {
        this.#verdicts.set(doId, notConfirmed(notConfirmedBy(code)));
      } else {
        await inCompany((db) => releaseDraft(db, companyId, doId, attempt?.id ?? null));
      }
    }
  }

  async #send(drafts: DeliveryOrderRow[]): Promise<{ attemptId: string; message: string }[] | Exclude<ErpAnswer<never>, { ok: true }>> {
    const { inCompany, companyId, erp, userId } = this.#context;
    const { courier, pickupSlot, parcels } = this.#request;
    const contents = await erp.parcelContents(drafts.map(({ id }) => id));
    if (!contents.ok) return contents;
    const detailsOf = new Map(parcels.map(({ doId, details }) => [doId, details]));

    const { claimed, refused } = await inCompany(async (db) => {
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
      await Promise.all(allProblems.map(({ doId, problem }) => saveProblem(db, companyId, doId, problem)));
      return { claimed: claim.claimed, refused: allProblems };
    });

    for (const { doId, problem } of refused) this.#verdicts.set(doId, failed(problem));
    const taken = new Set([...claimed, ...refused].map(({ doId }) => doId));
    for (const { id } of drafts) if (!taken.has(id)) this.#verdicts.set(id, notConfirmed(BEING_BOOKED));
    return this.#createOrders(claimed);
  }

  async #createOrders(claimed: ClaimedOrder[]): Promise<{ attemptId: string; message: string }[]> {
    const { inCompany, companyId } = this.#context;
    const { courier } = this.#request;
    if (claimed.length === 0) return [];
    const answers = new Map((await courier.createOrders(claimed.map(({ order }) => order))).map(({ id, result }) => [id, result]));
    const unsure = claimed.filter(({ order }) => answers.get(order.orderRef)?.outcome === Outcome.NOT_SURE).map(({ order }) => order.orderRef);
    const lookups = unsure.length === 0 ? [] : await courier.findOrders(FindBy.ORDER_REF, unsure);
    const foundOf = new Map(lookups.map(({ id, result }) => [id, result.outcome === Outcome.OK ? result.value : null]));

    const systemFailures: { attemptId: string; message: string }[] = [];
    await inCompany(async (db) => {
      const save = async ({ doId, attemptId, order }: ClaimedOrder) => {
        const answer = answers.get(order.orderRef);
        const found = foundOf.get(order.orderRef) ?? null;
        if (answer?.outcome === Outcome.OK) {
          const now = new Date();
          const booked = { ...answer.value, status: CourierStatus.BOOKED, statusCode: null, statusAt: now, bookedAt: now };
          await saveBooked(db, companyId, { doId, attemptId, order: booked, reply: answer.value });
        } else if (found !== null) {
          await saveBooked(db, companyId, { doId, attemptId, order: existingOrder(found), reply: null });
        } else if (answer?.outcome === Outcome.FAILED) {
          const { failure } = answer;
          await saveNotBooked(db, companyId, { doId, attemptId, failure });
          if (failure.kind === CourierErrorKind.SYSTEM) systemFailures.push({ attemptId, message: failure.message });
          this.#verdicts.set(doId, { result: BookingOutcome.FAILED, error: { kind: failure.kind, message: failure.message } });
        } else {
          const messageForStaff = notConfirmedBy(courier.code);
          const failure: CourierFailure = answer?.failure ?? { kind: CourierErrorKind.SYSTEM, message: 'The courier left this order out of its answer.', rawCode: null, rawReply: null };
          await saveNotSure(db, companyId, { doId, attemptId, failure, messageForStaff });
          this.#verdicts.set(doId, notConfirmed(messageForStaff));
        }
      };
      await Promise.all(claimed.map(save));
    });
    return systemFailures;
  }

  async #finish(rows: DeliveryOrderRow[]): Promise<void> {
    const { inCompany, companyId, erp } = this.#context;
    const toCancel: { row: DeliveryOrderRow; reason: string }[] = [];
    const toConfirm: DeliveryOrderRow[] = [];
    for (const row of rows) {
      if (row.courierStatus === CourierStatus.CANCELLED) toCancel.push({ row, reason: row.cancelReason ?? ORDER_WAS_CANCELLED });
      else if (row.doStatus === DoStatus.CANCELLED) toCancel.push({ row, reason: 'This delivery order is cancelled. Make a new parcel.' });
      else if (row.doStatus === DoStatus.DRAFT || row.lastErrorKind !== null) toConfirm.push(row);
      else this.#verdicts.set(row.id, BOOKED);
    }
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

  async #leaveUnfinished(row: DeliveryOrderRow, message = row.courier === null ? '' : erpNotUpdated(row.courier)): Promise<void> {
    const { inCompany, companyId } = this.#context;
    await inCompany((db) => saveUnfinished(db, companyId, [row.id], message));
    this.#verdicts.set(row.id, erpPending(message));
  }

  async #cancel(toCancel: { row: DeliveryOrderRow; reason: string }[]): Promise<void> {
    const { inCompany, companyId, userId, couriers, erp } = this.#context;
    const live = toCancel.filter(({ row }) => row.courierStatus !== CourierStatus.CANCELLED);
    const stillLive = new Set<string>();
    for (const [code, rows] of groupByCourier(live.map(({ row }) => row))) {
      const answers = (await couriers.withCode(code)?.cancelOrders(rows.map(({ trackingNo }) => trackingNo ?? ''))) ?? [];
      const done = new Set(answers.filter(({ result }) => result.outcome === Outcome.OK).map(({ id }) => id));
      for (const row of rows) if (!done.has(row.trackingNo ?? '')) stillLive.add(row.id);
    }
    for (const { row, reason } of toCancel) {
      if (stillLive.has(row.id)) {
        const name = row.courier === null ? 'The courier' : nameOf(row.courier);
        await this.#leaveUnfinished(row, `${reason} ${name} could not cancel its order yet. Please try again.`);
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
  }

  async #tellIt(systemFailures: { attemptId: string; message: string }[]): Promise<void> {
    const [first] = systemFailures;
    if (first === undefined) return;
    await tellIt(this.#context, { courier: this.#request.courier.code, reason: first.message, attemptIds: systemFailures.map(({ attemptId }) => attemptId) });
  }

  async #results(): Promise<BookingResult[]> {
    const { inCompany, companyId } = this.#context;
    const rows = new Map((await inCompany((db) => findDeliveryOrders(db, companyId, this.#doIds))).map((row) => [row.id, row]));
    return this.#doIds.map((doId) => {
      const row = rows.get(doId);
      const verdict = this.#verdicts.get(doId) ?? failed('This delivery order was not found.');
      return { doId, doNumber: row?.doNumber ?? null, trackingNo: row?.trackingNo ?? null, feeEstimateSen: row?.feeEstimateSen ?? null, ...verdict };
    });
  }
}

/**
 * Books each DO at the courier and has the ERP confirm it (D24). It carries on where an earlier try stopped, so it is safe to repeat.
 * The answer is a failure only when the ERP could not say what is in the parcels; then nothing was sent to the courier.
 */
export function bookParcels(context: BookingContext, request: BookingRequest): Promise<ErpAnswer<BookingResult[]>> {
  return new Booking(context, request).run();
}
