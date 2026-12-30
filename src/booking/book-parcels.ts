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
import { isRecord, textOf } from '../courier/json';
import { isCollected } from '../courier/status-label';
import type { CompanyDatabase, InCompany } from '../db/client';
import { findDosWaiting, findLastPresses, type LastPress } from '../db/booking-jobs';
import {
  COLLECTED_AFTER_CANCEL,
  claimDrafts,
  clearErrors,
  findDeliveryOrders,
  findLastAttempts,
  forgetCancel,
  lockDeliveryOrders,
  refusedCancelToldToStaff,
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
  type LastAttempt,
  type ParcelDetails,
} from '../db/courier-orders';
import { findCourierSettings } from '../db/courier-settings';
import { AttemptOutcome, DoStatus, EventSource, type SentOrder } from '../db/schema';
import { keepTurns, releaseTurns, takeTurns } from '../db/parcel-turns';
import { MARKED_BY_STAFF, findStatusEvents, markEventsProcessed, type StatusEventRow } from '../db/status-events';
import { ErpFailure, type ErpAlert, type ErpDecision } from '../erp/client';
import { NOT_AVAILABLE, errorForLog } from '../routes/errors';
import { adoptOrder, erpNotUpdated, hasNoOrder, latestStatus, saveFoundStatus, wasCollected } from './adopt';
import { BEING_BOOKED, BOOKED_AGAIN, BookingOutcome, type BookingResult } from './booking-result';
import {
  CANCEL_NOT_IN_ERP,
  cancelHasProblem,
  cancelNotAccepted,
  cancelNotSure,
  isCancelAsked,
  isCancelNotAccepted,
  isCancelOpen,
  isItToldOfCancel,
  isNotCancelled,
  notCancelled,
  readNotCancelled,
  withoutNotCancelled,
} from './cancel-words';
import { SystemActor, type BookingContext } from './context';
import { hasCollected, isOfParcel } from './has-collected';
import { isNote, noteFor } from './note';
import { orderFrom } from './order-from';
import { tellIt } from './tell-it';

/** What was asked for: DOs without repeats. Null details keep the saved ones. A null `newOrder` only finishes the orders a courier already has. Only a person can make a new one. */
export interface BookingRequest {
  newOrder: { courier: ShownCourier; pickupSlot: PickupSlot } | null;
  parcels: { doId: string; details: ParcelDetails | null }[];
}

/**
 * The answer to a press, or null when nobody waits for one. Staff read it until `readUntil`; after that they hear by the ERP's bell what they would have read (D19).
 * `stillToBook` leaves out the DOs that have their answer already or that a later press has. It is asked while nobody else can work on them.
 */
export type Answer = {
  readUntil: Date;
  stillToBook: (db: CompanyDatabase, doIds: string[]) => Promise<string[]>;
  save: (db: CompanyDatabase, results: BookingResult[]) => Promise<unknown>;
} | null;

/** Says that a booking broke. `unanswered` names the DOs whose orders went to the courier in this run without an answer being saved. */
export class BookingStopped extends Error {
  readonly unanswered: string[];

  constructor(cause: Error, unanswered: string[]) {
    super('the booking stopped', { cause });
    this.name = 'BookingStopped';
    this.unanswered = unanswered;
  }
}

interface Wish {
  pickupSlot: PickupSlot | null;
  details: ParcelDetails | SentOrder | null;
  isTold: boolean;
}

interface Verdict {
  result: BookingOutcome;
  error: BookingResult['error'];
}

interface CancelProblem {
  text: string;
  isRefused: boolean;
  courierError: string | null;
}

interface News {
  alert: ErpAlert;
  rest: string | null;
}

interface ErpStep {
  doId: string;
  start: () => Promise<void>;
}

interface SystemFailure {
  courier: CourierCode;
  attemptId: string | null;
  message: string;
}

/** One DO takes at most this many calls to the ERP: its contents, the confirmation, IT's bell, picked up, delivered, and the bell to staff. */
export const MOST_CALLS_FOR_ONE = 6;
const CALLS_TO_SHIP = 2;
const CALLS_TO_CONFIRM = 1;
const CALLS_TO_TELL_IT = 1;
const CALLS_TO_CANCEL = 1;
const MOST_DOS_TO_CONFIRM_AT_ONCE = 20;
const CUT_OFF_AFTER_SECONDS = 5 * 60;
const NEW_ORDER_MAY_BE_HIDDEN_SECONDS = 60;
const JUST_TOLD_SECONDS = 60;

const mayBeHidden = ({ bookedAt }: DeliveryOrderRow) => bookedAt !== null && Date.now() - bookedAt.getTime() < NEW_ORDER_MAY_BE_HIDDEN_SECONDS * 1_000;

const ORDER_WAS_CANCELLED = 'The courier order was cancelled. Make a new parcel.';

const nameOf = (code: CourierCode) => COURIER_NAMES[shownCourier(code)];
const courierOf = ({ courier }: DeliveryOrderRow) => (courier === null ? 'The courier' : nameOf(courier));
const notConfirmedBy = (code: CourierCode) => `${nameOf(code)} has not confirmed this order yet. The TMS will check again by itself.`;

const DO_IS_CANCELLED = 'This delivery order is cancelled. Make a new parcel.';
const NEEDS_SLOT = 'The courier has no order for this parcel. Pick a pickup slot and book it again.';
/** What staff see when the TMS stops trying a booking that fails each time (D19). */
export const GAVE_UP = 'This parcel could not be booked. IT has been told. Please try again later.';
const NOT_FOUND = 'This delivery order was not found.';
const NOTHING_SENT = 'The ERP did not answer. Nothing was sent to the courier. Please try again.';

const failedBySystem = (message: string): Verdict => ({ result: BookingOutcome.FAILED, error: { kind: CourierErrorKind.SYSTEM, message } });
const failed = (message: string): Verdict => ({ result: BookingOutcome.FAILED, error: { kind: CourierErrorKind.DATA, message } });
const notConfirmed = (message: string): Verdict => ({ result: BookingOutcome.NOT_CONFIRMED, error: { kind: CourierErrorKind.SYSTEM, message } });
const erpPending = (message: string): Verdict => ({ result: BookingOutcome.ERP_PENDING, error: { kind: CourierErrorKind.SYSTEM, message } });
const cancelled = (message: string): Verdict => ({ result: BookingOutcome.CANCELLED, error: { kind: CourierErrorKind.DATA, message } });
const BOOKED: Verdict = { result: BookingOutcome.BOOKED, error: null };

const linesOf = (...lines: (string | null)[]): string | null => {
  const said = lines.filter((line) => line !== null);
  return said.length === 0 ? null : said.join('\n');
};

function courierErrorIn({ kind, message, rawCode, rawReply }: CourierFailure): string | null {
  if (kind !== CourierErrorKind.SYSTEM || rawCode === null) return null;
  const ownWords = isRecord(rawReply) ? textOf(rawReply['message']) : null;
  return `${message} (${ownWords === null ? rawCode : `${rawCode}: ${ownWords}`})`;
}

function groupByCourier(rows: DeliveryOrderRow[]): Map<CourierCode, DeliveryOrderRow[]> {
  const groups = new Map<CourierCode, DeliveryOrderRow[]>();
  for (const row of rows) {
    if (row.courier !== null) groups.set(row.courier, [...(groups.get(row.courier) ?? []), row]);
  }
  return groups;
}

const SOURCE_OF: Record<SystemActor, EventSource> = { [SystemActor.CRON]: EventSource.HOURLY_CHECK, [SystemActor.WEBHOOK]: EventSource.WEBHOOK };

const isUnfinished = (row: DeliveryOrderRow, events: StatusEventRow[]) =>
  row.doStatus === DoStatus.DRAFT || row.lastErrorKind !== null || events.some((event) => isOfParcel(row, event) && event.processedAt === null);

const hasJustToldUs = (row: DeliveryOrderRow, events: StatusEventRow[]) =>
  events.some((event) => isOfParcel(row, event) && event.source === EventSource.WEBHOOK && Date.now() - event.receivedAt.getTime() < JUST_TOLD_SECONDS * 1_000);

const isMarkNewToErp = (row: DeliveryOrderRow, events: StatusEventRow[]) => events.some((event) => isOfParcel(row, event) && event.statusCode === MARKED_BY_STAFF && event.processedAt === null);

const mustAskCourier = (row: DeliveryOrderRow, events: StatusEventRow[]) =>
  (row.doStatus === DoStatus.DRAFT || row.lastErrorKind !== null) && !hasJustToldUs(row, events) && !isMarkNewToErp(row, events);

const isCancelled = (row: DeliveryOrderRow) => row.courierStatus === CourierStatus.CANCELLED || row.doStatus === DoStatus.CANCELLED;

function notUsed(last: LastAttempt | undefined): { pickupSlot: PickupSlot; details: SentOrder } | null {
  if (last === undefined || last.request === null || last.outcome === AttemptOutcome.OK) return null;
  const { start, end } = last.request.pickupSlot;
  return { pickupSlot: { start: new Date(start), end: new Date(end) }, details: last.request };
}

const notUsedPress = (press: LastPress | undefined, last: LastAttempt | undefined): LastPress | undefined =>
  press !== undefined && last?.outcome === AttemptOutcome.OK && last.createdAt >= press.createdAt ? undefined : press;

const resultOf = (doId: string, row: DeliveryOrderRow | undefined, verdict: Verdict, note: string | null): BookingResult => ({
  doId,
  doNumber: row?.doNumber ?? null,
  trackingNo: row?.trackingNo ?? null,
  feeEstimateSen: row?.feeEstimateSen ?? null,
  note,
  ...verdict,
});

class Booking {
  readonly #context: BookingContext;
  readonly #request: BookingRequest;
  readonly #doIds: string[];
  readonly #answer: Answer;
  readonly #source: EventSource;
  readonly #verdicts = new Map<string, Verdict>();
  readonly #busy = new Set<string>();
  readonly #noCallsLeft = new Set<string>();
  readonly #unanswered = new Set<string>();
  readonly #knownAlive = new Set<string>();
  readonly #doNumbers = new Map<string, string>();
  readonly #news = new Map<string, News>();
  readonly #systemFailures: SystemFailure[] = [];
  #callsToKeep = CALLS_TO_CONFIRM + CALLS_TO_TELL_IT;

  constructor(context: BookingContext, request: BookingRequest, answer: Answer) {
    this.#context = context;
    this.#request = request;
    this.#answer = answer;
    this.#doIds = request.parcels.map(({ doId }) => doId);
    this.#source = typeof context.actor === 'number' ? EventSource.MANUAL : SOURCE_OF[context.actor];
  }

  async run(): Promise<string[]> {
    try {
      await this.#book();
      await this.#tellStaff();
      return [...this.#busy];
    } catch (error) {
      const deliveryOrders = this.#doIds.map((doId) => this.#doNumbers.get(doId) ?? doId);
      const cause = error instanceof Error ? error : new Error('unknown');
      console.error({ event: 'booking-stopped', deliveryOrders, ...errorForLog(cause) });
      throw new BookingStopped(cause, [...this.#unanswered]);
    }
  }

  async #book(): Promise<void> {
    const locked = (await this.#openRows()).filter((row) => row.trackingNo === null && row.courierOrderRef !== null);
    await Promise.all([...groupByCourier(locked)].map(([code, rows]) => this.#settle(code, rows)));

    const untracked = (await this.#openRows()).filter(({ trackingNo }) => trackingNo === null);
    for (const row of untracked) {
      if (row.doStatus === DoStatus.CANCELLED) this.#verdicts.set(row.id, cancelled(DO_IS_CANCELLED));
      else if (row.doStatus !== DoStatus.DRAFT) this.#verdicts.set(row.id, failed('This delivery order is no longer a draft, so it cannot be booked.'));
      else if (row.courierOrderRef !== null) this.#busy.add(row.id);
    }
    const drafts = untracked.filter(({ id }) => !this.#isSettled(id));
    if (drafts.length > 0) await this.#send(drafts);

    await this.#askAgain();
    await Promise.all([this.#finish(await this.#trackedRows()), this.#tellIt()]);
  }

  async #tellStaff(): Promise<void> {
    if (!(await this.#saveAnswer())) await this.#ringNews();
  }

  async #saveAnswer(): Promise<boolean> {
    const answer = this.#answer;
    if (answer === null) return false;
    const { inCompany } = this.#context;
    const results = await this.#results();
    return inCompany(async (db) => {
      const isRead = Date.now() < answer.readUntil.getTime();
      if (isRead && this.#news.size > 0) await this.#forgetNews(db, [...this.#news.keys()]);
      await answer.save(db, results);
      return isRead;
    });
  }

  async #forgetNews(db: CompanyDatabase, doIds: string[]): Promise<void> {
    const { companyId } = this.#context;
    await clearErrors(db, companyId, doIds);
    for (const doId of doIds) {
      const rest = this.#news.get(doId)?.rest ?? null;
      if (rest !== null) await saveUnfinished(db, companyId, [doId], rest);
    }
  }

  async #ringNews(): Promise<void> {
    const { inCompany, erp } = this.#context;
    for (const [doId, { alert }] of this.#news) {
      if (!erp.hasRoomFor(1)) return;
      try {
        if (await erp.alertCourierProblem(doId, alert)) await inCompany((db) => this.#forgetNews(db, [doId]));
      } catch (error) {
        console.error({ event: 'bell-not-finished', deliveryOrder: this.#doNumbers.get(doId) ?? doId, ...errorForLog(error instanceof Error ? error : new Error('unknown')) });
      }
    }
  }

  #isSettled(doId: string): boolean {
    return this.#verdicts.has(doId) || this.#hasNoResult(doId);
  }

  #hasNoResult(doId: string): boolean {
    return this.#busy.has(doId) || this.#noCallsLeft.has(doId);
  }

  async #trackedRows(): Promise<DeliveryOrderRow[]> {
    return (await this.#openRows()).filter(({ trackingNo }) => trackingNo !== null);
  }

  async #eventsOf(rows: DeliveryOrderRow[]): Promise<StatusEventRow[]> {
    const { inCompany, companyId } = this.#context;
    if (rows.length === 0) return [];
    return inCompany((db) =>
      findStatusEvents(
        db,
        companyId,
        rows.map(({ id }) => id),
      ),
    );
  }

  async #askAgain(): Promise<void> {
    const tracked = await this.#trackedRows();
    const events = await this.#eventsOf(tracked);
    const toAsk = tracked.filter((row) => !this.#knownAlive.has(row.id) && !isCancelled(row) && mustAskCourier(row, events));
    await Promise.all([...groupByCourier(toAsk)].map(([code, rows]) => this.#refresh(code, rows)));
  }

  async #refresh(code: CourierCode, rows: DeliveryOrderRow[]): Promise<void> {
    const { inCompany, companyId, couriers } = this.#context;
    const numbers = rows.map(({ trackingNo }) => trackingNo ?? '');
    const answers = new Map((await couriers.withCode(code)?.findOrders(FindBy.TRACKING_NO, numbers))?.map(({ id, result }) => [id, result]));
    for (const row of rows) {
      const answer = answers.get(row.trackingNo ?? '');
      if (answer?.outcome !== Outcome.OK) {
        if (answer?.failure.kind === CourierErrorKind.SYSTEM) this.#systemFailures.push({ courier: code, attemptId: null, message: answer.failure.message });
        await this.#leaveUnfinished(row, withoutNotCancelled(row.lastErrorMessage) ?? erpNotUpdated(code));
        continue;
      }
      const found = answer.value;
      if (found === null && mayBeHidden(row) && isCancelAsked(row)) await this.#leaveAsked(row);
      else if (found === null && mayBeHidden(row)) await this.#waitForErp(row, code);
      else if (found === null) await this.#leaveUnfinished(row, hasNoOrder(code));
      else await inCompany((db) => saveFoundStatus(db, companyId, { doId: row.id, doStatus: row.doStatus, courier: code, found, source: this.#source }));
    }
  }

  async #openRows(): Promise<DeliveryOrderRow[]> {
    const { inCompany, companyId } = this.#context;
    const rows = await inCompany((db) => findDeliveryOrders(db, companyId, this.#doIds));
    for (const { id, doNumber } of rows) this.#doNumbers.set(id, doNumber);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return this.#doIds.flatMap((doId) => byId.get(doId) ?? []).filter(({ id }) => !this.#isSettled(id));
  }

  async #adopt(doId: string, courier: CourierCode, found: FoundParcel): Promise<void> {
    const { inCompany, companyId } = this.#context;
    await inCompany((db) => adoptOrder(db, companyId, { doId, courier, found, source: this.#source }));
    this.#knownAlive.add(doId);
  }

  async #settle(code: CourierCode, rows: DeliveryOrderRow[]): Promise<void> {
    const { inCompany, companyId, couriers } = this.#context;
    const ids = rows.map(({ id }) => id);
    const attempts = await inCompany((db) => findLastAttempts(db, companyId, ids));
    const waiting = await this.#waitingForAnotherBooking(ids);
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
        this.#busy.add(doId);
      } else if (attempt?.isRunning === false && attempt.secondsSinceAnswer < NEW_ORDER_MAY_BE_HIDDEN_SECONDS) {
        this.#verdicts.set(doId, notConfirmed(notConfirmedBy(code)));
      } else if (waiting.has(doId)) {
        this.#verdicts.set(doId, notConfirmed(notConfirmedBy(code)));
      } else {
        await inCompany((db) => releaseDraft(db, companyId, { doId, attemptId: attempt?.id ?? null, needsSlot: NEEDS_SLOT }));
      }
    }
  }

  async #waitingForAnotherBooking(doIds: string[]): Promise<Set<string>> {
    const { inCompany, companyId } = this.#context;
    return this.#request.newOrder === null ? inCompany((db) => findDosWaiting(db, companyId, doIds)) : new Set();
  }

  async #askForSlot(drafts: DeliveryOrderRow[]): Promise<void> {
    const { inCompany, companyId } = this.#context;
    const waiting = await this.#waitingForAnotherBooking(drafts.map(({ id }) => id));
    for (const { id, lastErrorKind } of drafts) {
      if (!waiting.has(id) && lastErrorKind === null) await inCompany((db) => saveProblem(db, companyId, id, { kind: CourierErrorKind.DATA, message: NEEDS_SLOT }));
      this.#verdicts.set(id, waiting.has(id) ? notConfirmed(BEING_BOOKED) : failed(NEEDS_SLOT));
    }
  }

  async #failBySystem(drafts: DeliveryOrderRow[], message: string): Promise<void> {
    const { inCompany, companyId } = this.#context;
    for (const { id } of drafts) {
      await inCompany((db) => saveProblem(db, companyId, id, { kind: CourierErrorKind.SYSTEM, message }));
      this.#verdicts.set(id, failedBySystem(message));
    }
  }

  async #send(drafts: DeliveryOrderRow[]): Promise<void> {
    const { inCompany, companyId, erp, actor, couriers } = this.#context;
    const { newOrder, parcels } = this.#request;
    if (newOrder === null || typeof actor !== 'number') {
      await this.#askForSlot(drafts);
      return;
    }
    const { pickupSlot } = newOrder;
    const courier = couriers.forNewOrders(newOrder.courier);
    if (courier === null) {
      await this.#failBySystem(drafts, NOT_AVAILABLE);
      return;
    }
    const contents = await erp.parcelContents(drafts.map(({ id }) => id));
    if (!contents.ok) {
      await this.#failBySystem(drafts, contents.failure === ErpFailure.REFUSED ? NOT_AVAILABLE : NOTHING_SENT);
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
        attemptedBy: actor,
        notConfirmedYet: notConfirmedBy(courier.code),
        orderFor: (row) => orderFrom(row, { items: contents.value.get(row.id)?.items ?? [], settings, pickupSlot, limits: courier.limits }),
      });
      const allProblems = [...problems, ...claim.refused];
      await Promise.all(allProblems.map(({ doId, problem }) => saveProblem(db, companyId, doId, { kind: CourierErrorKind.DATA, message: problem })));
      return { claimed: claim.claimed, refused: allProblems };
    });

    for (const { doId } of claimed) this.#unanswered.add(doId);
    for (const { doId, problem } of refused) this.#verdicts.set(doId, failed(problem));
    const taken = new Set([...claimed, ...refused].map(({ doId }) => doId));
    for (const { id } of drafts) if (!taken.has(id)) this.#busy.add(id);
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
      await lockDeliveryOrders(
        db,
        companyId,
        claimed.map(({ doId }) => doId),
      );
      const save = async (claim: ClaimedOrder) => {
        const { doId, attemptId, order } = claim;
        const answer = answers.get(order.orderRef);
        const found = foundOf.get(order.orderRef) ?? null;
        if (answer?.outcome === Outcome.OK) {
          const now = new Date();
          const booked = { ...answer.value, status: CourierStatus.BOOKED, statusCode: null, statusAt: now, bookedAt: now };
          await saveBooked(db, companyId, { doId, attemptId, order: booked, reply: answer.value, erpNotUpdated: erpNotUpdated(code), details: {} });
          this.#knownAlive.add(doId);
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
    for (const { doId } of claimed) this.#unanswered.delete(doId);
  }

  async #finish(rows: DeliveryOrderRow[]): Promise<void> {
    const toCancel: { row: DeliveryOrderRow; reason: string }[] = [];
    const toConfirm: DeliveryOrderRow[] = [];
    const toShip: DeliveryOrderRow[] = [];
    const done: DeliveryOrderRow[] = [];
    const { alive, forErp } = await this.#cancelAsAsked(rows.filter(isCancelOpen));
    const toFinish = [...rows.filter((row) => !isCancelOpen(row)), ...alive];
    const events = await this.#eventsOf(toFinish);
    for (const row of toFinish) {
      if (row.courierStatus === CourierStatus.CANCELLED) toCancel.push({ row, reason: row.cancelReason ?? ORDER_WAS_CANCELLED });
      else if (row.doStatus === DoStatus.CANCELLED) toCancel.push({ row, reason: DO_IS_CANCELLED });
      else if (!isUnfinished(row, events)) done.push(row);
      else if (hasCollected(row, events)) toShip.push(row);
      else if (row.doStatus === DoStatus.DRAFT) toConfirm.push(row);
      else done.push(row);
    }
    await this.#close(done);
    this.#callsToKeep = Math.max(1, Math.ceil(toConfirm.length / MOST_DOS_TO_CONFIRM_AT_ONCE)) * CALLS_TO_CONFIRM + CALLS_TO_TELL_IT;
    await this.#takeInOrder([...forErp, ...(await this.#shipping(toShip, this.#callsToKeep))]);
    for (let start = 0; start < toConfirm.length; start += MOST_DOS_TO_CONFIRM_AT_ONCE) {
      toCancel.push(...(await this.#confirm(toConfirm.slice(start, start + MOST_DOS_TO_CONFIRM_AT_ONCE))));
    }
    await this.#cancel(toCancel);
  }

  async #confirm(rows: DeliveryOrderRow[]): Promise<{ row: DeliveryOrderRow; reason: string }[]> {
    const { erp } = this.#context;
    if (!erp.hasRoomFor(CALLS_TO_CONFIRM + CALLS_TO_TELL_IT)) {
      for (const { id } of rows) this.#noCallsLeft.add(id);
      return [];
    }
    const answer = await erp.confirmDos(rows.map(({ id }) => id));
    const refused: { row: DeliveryOrderRow; reason: string }[] = [];
    const confirmed: DeliveryOrderRow[] = [];
    for (const row of rows) {
      const refusal = answer.ok ? answer.value.get(row.id) : undefined;
      if (refusal === null) confirmed.push(row);
      else if (refusal !== undefined) refused.push({ row, reason: refusal });
      else if (row.courier !== null) await this.#waitForErp(row, row.courier);
    }
    await this.#close(confirmed);
    return refused;
  }

  async #close(rows: DeliveryOrderRow[]): Promise<void> {
    const { inCompany, companyId } = this.#context;
    const wishes = await this.#wishesOf(rows.filter(({ lastErrorKind }) => this.#request.newOrder !== null || lastErrorKind !== null));
    for (const row of rows) {
      this.#verdicts.set(row.id, BOOKED);
      const wish = wishes.get(row.id);
      const note = wish === undefined || wish.isTold ? null : this.#noteOn(row, wish);
      const failedCancel = readNotCancelled(row.lastErrorMessage);
      const text = linesOf(failedCancel?.said ?? null, note);
      if (text === null) continue;
      await inCompany((db) => saveUnfinished(db, companyId, [row.id], text));
      if (failedCancel === null) this.#addNews(row, { about: 'NOT_AS_ASKED', title: 'check the courier order', body: text, rest: null });
      else this.#addNews(row, { about: `NOT_CANCELLED:${failedCancel.when}`, title: 'not cancelled', body: text, rest: null });
    }
    const closed = rows.filter(({ id, lastErrorKind }) => lastErrorKind !== null && !this.#news.has(id)).map(({ id }) => id);
    if (closed.length > 0) await inCompany((db) => clearErrors(db, companyId, closed));
  }

  async #wishesOf(rows: DeliveryOrderRow[]): Promise<Map<string, Wish>> {
    if (rows.length === 0) return new Map();
    const { inCompany, companyId } = this.#context;
    const { newOrder, parcels } = this.#request;
    const ids = rows.map(({ id }) => id);
    const [attempts, presses] = await inCompany(
      async (db) => [await findLastAttempts(db, companyId, ids), newOrder === null ? await findLastPresses(db, companyId, ids) : new Map<string, LastPress>()] as const,
    );
    const detailsOf = new Map(parcels.map(({ doId, details }) => [doId, details]));
    const wishOf = (doId: string): Wish => {
      const attempt = attempts.get(doId);
      const unused = notUsed(attempt);
      const press = notUsedPress(presses.get(doId), attempt);
      return {
        pickupSlot: newOrder?.pickupSlot ?? press?.pickupSlot ?? unused?.pickupSlot ?? null,
        details: detailsOf.get(doId) ?? press?.details ?? unused?.details ?? null,
        isTold: press?.isTold ?? false,
      };
    };
    return new Map(ids.map((doId) => [doId, wishOf(doId)]));
  }

  #noteOn(row: DeliveryOrderRow, wish: Wish | undefined): string | null {
    return row.courier === null || wish === undefined ? null : noteFor(nameOf(row.courier), row, wish);
  }

  #addNews({ id, doNumber }: DeliveryOrderRow, { about, title, body, rest }: { about: string; title: string; body: string; rest: string | null }): void {
    this.#news.set(id, { alert: { title: `Parcel ${doNumber}: ${title}`, body, dedupeKey: `COURIER_PROBLEM:${id}:${about}` }, rest });
  }

  async #takeInOrder(steps: ErpStep[]): Promise<void> {
    const placeOf = new Map(this.#doIds.map((doId, place) => [doId, place]));
    for (const { start } of steps.toSorted((one, other) => (placeOf.get(one.doId) ?? 0) - (placeOf.get(other.doId) ?? 0))) await start();
  }

  async #shipping(rows: DeliveryOrderRow[], callsToKeep: number): Promise<ErpStep[]> {
    const events = await this.#eventsOf(rows);
    return rows.map((row) => ({
      doId: row.id,
      start: () =>
        this.#ship(
          row,
          events.filter((event) => isOfParcel(row, event)),
          callsToKeep,
        ),
    }));
  }

  async #erpHas(events: StatusEventRow[]): Promise<void> {
    const { inCompany, companyId } = this.#context;
    const open = events.filter(({ processedAt }) => processedAt === null).map(({ id }) => id);
    if (open.length > 0) await inCompany((db) => markEventsProcessed(db, companyId, open));
  }

  async #leaveRefusedCancel(row: DeliveryOrderRow, text: string): Promise<void> {
    await this.#leaveUnfinished(row, text);
    this.#addNews(row, { about: 'NOT_CANCELLED_IN_ERP', title: 'not cancelled in the ERP', body: text, rest: refusedCancelToldToStaff(row, text) });
  }

  async #ship(row: DeliveryOrderRow, ofParcel: StatusEventRow[], callsToKeep: number): Promise<void> {
    const { erp } = this.#context;
    if (!erp.hasRoomFor(CALLS_TO_SHIP + callsToKeep)) {
      this.#noCallsLeft.add(row.id);
      return;
    }
    const now = row.courierStatusAt ?? new Date();
    const pickedUpAt = ofParcel.find(({ courier, status, statusCode }) => isCollected(courier, status, statusCode))?.occurredAt ?? now;
    const deliveredAt = ofParcel.find(({ status }) => status === CourierStatus.DELIVERED)?.occurredAt ?? (row.courierStatus === CourierStatus.DELIVERED ? now : null);
    const answer = await this.#tellErpOfShipping(row.id, pickedUpAt, deliveredAt);
    if (answer.ok) {
      await this.#erpHas(ofParcel);
      await this.#close([row]);
    } else if (answer.failure === ErpFailure.DECLINED && row.courier !== null) {
      await this.#leaveUnfinished(row, `${nameOf(row.courier)} has collected this parcel, but the ERP did not accept that. ${answer.message}`);
    } else if (row.courier !== null) {
      await this.#waitForErp(row, row.courier);
    }
  }

  async #tellErpOfShipping(doId: string, pickedUpAt: Date, deliveredAt: Date | null): Promise<ErpDecision<true>> {
    const { erp } = this.#context;
    const pickedUp = await erp.markPickedUp(doId, pickedUpAt);
    return pickedUp.ok && deliveredAt !== null ? erp.markDelivered(doId, deliveredAt) : pickedUp;
  }

  async #waitForErp(row: DeliveryOrderRow, courier: CourierCode): Promise<void> {
    if (isNote(nameOf(courier), row.lastErrorMessage)) this.#verdicts.set(row.id, erpPending(erpNotUpdated(courier)));
    else await this.#leaveUnfinished(row, erpNotUpdated(courier));
  }

  async #leaveUnfinished(row: DeliveryOrderRow, message: string): Promise<void> {
    const { inCompany, companyId } = this.#context;
    const failedCancel = readNotCancelled(row.lastErrorMessage);
    const text = failedCancel === null ? message : `${failedCancel.said}\n${message}`;
    await inCompany((db) => saveUnfinished(db, companyId, [row.id], text));
    if (failedCancel !== null) this.#addNews(row, { about: `NOT_CANCELLED:${failedCancel.when}`, title: 'not cancelled', body: failedCancel.said, rest: message });
    this.#verdicts.set(row.id, erpPending(message));
  }

  async #leaveAsked(row: DeliveryOrderRow): Promise<void> {
    await this.#leaveUnfinished(row, isItToldOfCancel(row.lastErrorMessage) ? row.lastErrorMessage : cancelNotSure(courierOf(row)));
  }

  async #cancelAtCourier(code: CourierCode, rows: DeliveryOrderRow[]): Promise<Map<string, CancelProblem>> {
    const { inCompany, companyId, couriers } = this.#context;
    const courier = couriers.withCode(code);
    const numbers = rows.map(({ trackingNo }) => trackingNo ?? '');
    const answers = new Map((await courier?.cancelOrders(numbers))?.map(({ id, result }) => [id, result]) ?? []);
    const notDone = rows.filter(({ trackingNo }) => answers.get(trackingNo ?? '')?.outcome !== Outcome.OK);
    if (notDone.length === 0) return new Map();
    const lookups = (await courier?.findOrders(FindBy.TRACKING_NO, notDone.map(({ trackingNo }) => trackingNo ?? ''))) ?? [];
    const foundOf = new Map(lookups.map(({ id, result }) => [id, result.outcome === Outcome.OK ? result.value : null]));
    const problems = new Map<string, CancelProblem>();
    for (const row of notDone) {
      const answer = answers.get(row.trackingNo ?? '');
      const found = foundOf.get(row.trackingNo ?? '') ?? null;
      if (found !== null && latestStatus(found).status === CourierStatus.CANCELLED) continue;
      const courierError = answer === undefined || answer.outcome === Outcome.OK ? null : courierErrorIn(answer.failure);
      problems.set(
        row.id,
        answer?.outcome === Outcome.FAILED
          ? { text: `${nameOf(code)} could not cancel its order. ${answer.failure.message}`, isRefused: answer.failure.kind === CourierErrorKind.DATA, courierError }
          : { text: `${nameOf(code)} could not cancel its order yet. The TMS will try again by itself.`, isRefused: false, courierError },
      );
      if (found === null || !wasCollected(code, found)) continue;
      await inCompany((db) => saveFoundStatus(db, companyId, { doId: row.id, doStatus: row.doStatus, courier: code, found, source: this.#source }));
    }
    return problems;
  }

  async #cancelAtCouriers(rows: DeliveryOrderRow[]): Promise<Map<string, CancelProblem>> {
    const groups = await Promise.all([...groupByCourier(rows)].map(([code, ofCourier]) => this.#cancelAtCourier(code, ofCourier)));
    return new Map(groups.flatMap((group) => [...group]));
  }

  async #cancelAsAsked(rows: DeliveryOrderRow[]): Promise<{ alive: DeliveryOrderRow[]; forErp: ErpStep[] }> {
    if (rows.length === 0) return { alive: [], forErp: [] };
    const { inCompany, companyId } = this.#context;
    const before = await this.#eventsOf(rows);
    const live = rows.filter((row) => row.courierStatus !== CourierStatus.CANCELLED && !hasCollected(row, before));
    const problemOf = await this.#cancelAtCouriers(live);
    const current = new Map((await this.#openRows()).map((row) => [row.id, row]));
    const events = await this.#eventsOf(rows);
    const alive = new Set<string>();
    const forErp: ErpStep[] = [];
    for (const row of rows) {
      const { id: doId } = row;
      const problem = problemOf.get(row.id);
      const isDone = row.courierStatus === CourierStatus.CANCELLED || (live.includes(row) && problem === undefined);
      const isGone = hasCollected(current.get(row.id) ?? row, events);
      const name = courierOf(row);
      const isItTold = isItToldOfCancel(row.lastErrorMessage);
      if (isDone) {
        const reason = row.cancelReason ?? ORDER_WAS_CANCELLED;
        if (isCancelAsked(row)) {
          await inCompany(async (db) => {
            await saveCancelled(db, companyId, { doId, by: row.cancelledBy, reason });
            if (!isItTold) await saveUnfinished(db, companyId, [doId], CANCEL_NOT_IN_ERP);
          });
        }
        forErp.push({ doId, start: () => this.#finishAskedCancel(row, reason) });
      } else if (isGone || problem?.isRefused === true) {
        const why = isGone ? `${name} has already collected it.` : (problem?.text ?? '');
        await inCompany((db) => forgetCancel(db, companyId, doId, notCancelled(new Date(), why)));
        alive.add(doId);
        if (isItTold) forErp.push({ doId, start: () => this.#tellItCourierAnswered(row, 'not cancelled') });
      } else {
        await this.#leaveAsked(row);
        const reason = problem?.courierError ?? null;
        if (reason === null) continue;
        console.error({ event: 'courier-cancel-failed', deliveryOrder: row.doNumber, reason });
        if (!isItTold) forErp.push({ doId, start: () => this.#tellItCancelFails(row, name, reason) });
      }
    }
    return { alive: (await this.#openRows()).filter(({ id }) => alive.has(id)), forErp };
  }

  async #tellItCancelFails(row: DeliveryOrderRow, name: string, reason: string): Promise<void> {
    const { companyId, erp } = this.#context;
    if (!erp.hasRoomFor(CALLS_TO_TELL_IT + this.#callsToKeep)) return;
    const isTold = await erp.alertCreateFailed({
      title: `Parcel ${row.doNumber} cannot be cancelled`,
      body: `${name} answers with an error when the TMS cancels this parcel. ${reason} The TMS tries again every 15 minutes, and tells you when ${name} has answered.`,
      dedupeKey: `CREATE_FAILED:${String(companyId)}:CANCEL:${row.id}`,
    });
    if (isTold) await this.#leaveUnfinished(row, cancelHasProblem(name));
  }

  async #tellItCourierAnswered(row: DeliveryOrderRow, how: string): Promise<void> {
    const { companyId, erp } = this.#context;
    const name = courierOf(row);
    const isTold =
      erp.hasRoomFor(CALLS_TO_TELL_IT + this.#callsToKeep) &&
      (await erp.alertCreateFailed({
        title: `Parcel ${row.doNumber}: ${name} answers again`,
        body: `${name} has answered the cancel of this parcel. It is ${how}.`,
        dedupeKey: `CREATE_FAILED:${String(companyId)}:CANCEL_ANSWERED:${row.id}`,
      }));
    if (!isTold) console.error({ event: 'it-not-told-of-answer', deliveryOrder: row.doNumber, answer: how });
  }

  async #finishAskedCancel(row: DeliveryOrderRow, reason: string): Promise<void> {
    const { inCompany, companyId, erp } = this.#context;
    const isItTold = isItToldOfCancel(row.lastErrorMessage);
    if (!erp.hasRoomFor(CALLS_TO_CANCEL + (isItTold ? CALLS_TO_TELL_IT : 0) + this.#callsToKeep)) {
      this.#noCallsLeft.add(row.id);
      return;
    }
    if (isItTold) {
      await this.#tellItCourierAnswered(row, 'cancelled');
      await inCompany((db) => saveUnfinished(db, companyId, [row.id], CANCEL_NOT_IN_ERP));
    }
    const events = await this.#eventsOf([row]);
    const answer = await erp.cancelDo(row.id, reason);
    if (answer.ok) {
      await this.#erpHas(events.filter((event) => isOfParcel(row, event)));
      await inCompany((db) => clearErrors(db, companyId, [row.id]));
      this.#verdicts.set(row.id, cancelled(reason));
    } else if (answer.failure === ErpFailure.DECLINED) {
      await this.#leaveRefusedCancel(row, cancelNotAccepted(answer.message));
    } else {
      await this.#leaveUnfinished(row, isCancelNotAccepted(row.lastErrorMessage) ? row.lastErrorMessage : CANCEL_NOT_IN_ERP);
    }
  }

  async #cancel(toCancel: { row: DeliveryOrderRow; reason: string }[]): Promise<void> {
    if (toCancel.length === 0) return;
    const { inCompany, companyId, actor, erp } = this.#context;
    const live = toCancel.filter(({ row }) => row.courierStatus !== CourierStatus.CANCELLED).map(({ row }) => row);
    const problemOf = await this.#cancelAtCouriers(live);
    const rows = await this.#openRows();
    const events = await this.#eventsOf(rows);
    const current = new Map(rows.map((row) => [row.id, row]));
    const collected: DeliveryOrderRow[] = [];
    for (const { row, reason } of toCancel) {
      const problem = problemOf.get(row.id);
      if (problem !== undefined) {
        const now = current.get(row.id) ?? row;
        const isGone = hasCollected(now, events);
        if (isGone && row.doStatus !== DoStatus.CANCELLED) collected.push(now);
        else if (isGone) await this.#leaveUnfinished(row, COLLECTED_AFTER_CANCEL);
        else await this.#leaveUnfinished(row, `${reason} ${problem.text}`);
        continue;
      }
      const isNews = reason !== DO_IS_CANCELLED && (row.doStatus !== DoStatus.CANCELLED || row.lastErrorKind !== null);
      await inCompany(async (db) => {
        if (row.courierStatus !== CourierStatus.CANCELLED) await saveCancelled(db, companyId, { doId: row.id, by: typeof actor === 'number' ? actor : null, reason });
        if (isNews) await saveUnfinished(db, companyId, [row.id], reason);
      });
      if (row.doStatus !== DoStatus.CANCELLED && !erp.hasRoomFor(CALLS_TO_CANCEL + CALLS_TO_TELL_IT)) {
        this.#noCallsLeft.add(row.id);
        continue;
      }
      const answer = row.doStatus === DoStatus.CANCELLED ? null : await erp.cancelDo(row.id, reason);
      if (answer?.ok === false) {
        if (answer.failure === ErpFailure.DECLINED) await this.#leaveRefusedCancel(row, `${reason} ${cancelNotAccepted(answer.message)}`);
        else await this.#leaveUnfinished(row, `${reason} The courier order is cancelled, but the ERP is not updated yet. The TMS will try again by itself.`);
        continue;
      }
      await this.#erpHas(events.filter((event) => isOfParcel(row, event)));
      if (isNews) this.#addNews(row, { about: 'CANCELLED', title: 'cancelled', body: `${reason} The TMS cancelled this parcel by itself.`, rest: null });
      else await inCompany((db) => clearErrors(db, companyId, [row.id]));
      this.#verdicts.set(row.id, cancelled(reason));
    }
    await this.#takeInOrder(await this.#shipping(collected, CALLS_TO_TELL_IT));
  }

  async #tellIt(): Promise<void> {
    const [first] = this.#systemFailures;
    if (first === undefined) return;
    const attemptIds = this.#systemFailures.flatMap(({ attemptId }) => (attemptId === null ? [] : [attemptId]));
    await tellIt(this.#context, { courier: first.courier, reason: first.message, attemptIds });
  }

  async #results(): Promise<BookingResult[]> {
    const { inCompany, companyId } = this.#context;
    const found = await inCompany((db) => findDeliveryOrders(db, companyId, this.#doIds));
    const wishes = await this.#wishesOf(found);
    const rows = new Map(found.map((row) => [row.id, row]));
    return this.#request.parcels
      .filter(({ doId }) => !this.#hasNoResult(doId))
      .map(({ doId }) => {
        const row = rows.get(doId);
        const verdict = this.#verdicts.get(doId) ?? failed(NOT_FOUND);
        const hasOrder = verdict.result === BookingOutcome.BOOKED || verdict.result === BookingOutcome.ERP_PENDING;
        if (!hasOrder || row === undefined) return resultOf(doId, row, verdict, null);
        const note = this.#noteOn(row, wishes.get(doId));
        const text = row.lastErrorMessage;
        if (!isNotCancelled(text)) return resultOf(doId, row, verdict, note);
        return resultOf(doId, row, verdict, this.#request.newOrder === null || (note !== null && text.includes(note)) ? text : linesOf(text, note));
      });
  }
}

/** The answer for a DO that someone else is working on, or whose booking was cut off a moment ago. */
export const beingBooked = (doId: string, row: DeliveryOrderRow | undefined): BookingResult => resultOf(doId, row, notConfirmed(BEING_BOOKED), null);

/** The answer for a DO that staff booked again after the booking that is asked about. */
export const bookedAgain = (doId: string, row: DeliveryOrderRow | undefined): BookingResult => resultOf(doId, row, notConfirmed(BOOKED_AGAIN), null);

function standingOf(row: DeliveryOrderRow | undefined): Verdict {
  if (row === undefined) return failed(NOT_FOUND);
  if (isCancelled(row)) return cancelled(row.cancelReason ?? DO_IS_CANCELLED);
  if (row.trackingNo !== null) return row.lastErrorMessage === null ? BOOKED : erpPending(row.lastErrorMessage);
  return row.courier !== null && row.courierOrderRef !== null ? notConfirmed(notConfirmedBy(row.courier)) : failedBySystem(GAVE_UP);
}

/** The answer for a DO whose booking failed each time, by how far it came: the courier may have the order, or surely has none. */
export const gaveUpOn = (doId: string, row: DeliveryOrderRow | undefined): BookingResult => resultOf(doId, row, standingOf(row), null);

/**
 * Books the DOs that nobody else is working on, and saves one result for each in the answer (D24). A step that was done before is not done again, so it is safe to repeat.
 * What staff must know stays on the DO until they can read it in the answer or somebody has the bell (D19).
 * Gives the DOs that someone else is working on. One that this run has no calls to the ERP left for gets no result either, and is not among them (D19).
 */
export async function bookParcels(context: BookingContext, request: BookingRequest, answer: Answer): Promise<string[]> {
  const { inCompany, companyId } = context;
  const holder = crypto.randomUUID();
  const asked = request.parcels.map(({ doId }) => doId);
  const { taken, toBook } = await inCompany(async (db) => {
    const got = await takeTurns(db, companyId, asked, holder);
    const wanted = answer === null || got.length === 0 ? got : await answer.stillToBook(db, got);
    const unwanted = got.filter((doId) => !wanted.includes(doId));
    if (unwanted.length > 0) await releaseTurns(db, companyId, unwanted, holder);
    return { taken: got, toBook: wanted };
  });
  const others = asked.filter((doId) => !taken.includes(doId));
  if (toBook.length === 0) return others;
  const whileHolding: InCompany = (work) =>
    inCompany(async (db) => {
      await keepTurns(db, companyId, toBook, holder);
      return work(db);
    });
  try {
    const mine = { ...request, parcels: request.parcels.filter(({ doId }) => toBook.includes(doId)) };
    const busy = await new Booking({ ...context, inCompany: whileHolding }, mine, answer).run();
    return [...busy, ...others];
  } finally {
    await inCompany((db) => releaseTurns(db, companyId, toBook, holder)).catch((error: unknown) => {
      console.error({ event: 'turns-not-released', ...(error instanceof Error ? errorForLog(error) : { reason: 'unknown' }) });
    });
  }
}
