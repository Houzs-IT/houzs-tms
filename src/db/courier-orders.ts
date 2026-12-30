import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, ne, notInArray, notLike, or, sql } from 'drizzle-orm';
import { CourierErrorKind, CourierStatus, type CourierCode, type CourierFailure, type CourierOrder, type PickupSlot } from '../courier/courier';
import type { CompanyDatabase } from './client';
import { AttemptOutcome, DeliveryType, DoStatus, createAttempts, deliveryOrders, statusEvents, type SentOrder } from './schema';

export type DeliveryOrderRow = typeof deliveryOrders.$inferSelect;

/** What staff fill in for one parcel, in whole grams, mm and sen. */
export interface ParcelDetails {
  returnWarehouseId: string;
  weightG: number;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  declaredValueSen: number;
}

/** The last attempt for a DO. One without an error message has no answer yet. */
export interface LastAttempt {
  id: string;
  createdAt: Date;
  isRunning: boolean;
  ageSeconds: number;
  secondsSinceAnswer: number;
  outcome: AttemptOutcome;
  request: SentOrder | null;
}

const errorColumns = (kind: CourierErrorKind, message: string) => ({ lastErrorKind: kind, lastErrorMessage: message });
const NO_ERROR = { lastErrorKind: null, lastErrorMessage: null };

const oneOf = (companyId: number, doId: string) =>
  and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), eq(deliveryOrders.id, doId));

const isFreeDraft = and(eq(deliveryOrders.doStatus, DoStatus.DRAFT), isNull(deliveryOrders.trackingNo), isNull(deliveryOrders.courierOrderRef));

/** The company's postage DOs among these ids. */
export function findDeliveryOrders(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<DeliveryOrderRow[]> {
  return db
    .select()
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), inArray(deliveryOrders.id, doIds)))
    .prepare('delivery_orders_by_id')
    .execute();
}

/** The DO this courier order was made for, or null. The order ref is the DO number, and the DO keeps it while the courier may have an order (D17). */
export async function findDoOfOrder(db: CompanyDatabase, companyId: number, { courier, orderRef }: { courier: CourierCode; orderRef: string }): Promise<DeliveryOrderRow | null> {
  const [row] = await db
    .select()
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), eq(deliveryOrders.courier, courier), eq(deliveryOrders.courierOrderRef, orderRef)))
    .prepare('do_of_order')
    .execute();
  return row ?? null;
}

/** The DO that an order was made for after all, though the TMS has given it up since. Null when the TMS never tried to make this order, or when its DO has one. */
export async function findDoOfLostOrder(db: CompanyDatabase, companyId: number, { courier, orderRef }: { courier: CourierCode; orderRef: string }): Promise<DeliveryOrderRow | null> {
  const attempt = db
    .select({ id: createAttempts.id })
    .from(createAttempts)
    .where(and(eq(createAttempts.companyId, companyId), eq(createAttempts.deliveryOrderId, deliveryOrders.id), eq(createAttempts.courier, courier), eq(createAttempts.orderRef, orderRef)));
  const [row] = await db
    .select()
    .from(deliveryOrders)
    .where(
      and(
        eq(deliveryOrders.companyId, companyId),
        eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE),
        eq(deliveryOrders.doNumber, orderRef),
        isNull(deliveryOrders.courierOrderRef),
        isNull(deliveryOrders.trackingNo),
        exists(attempt),
      ),
    )
    .limit(1)
    .prepare('do_of_lost_order')
    .execute();
  return row ?? null;
}

/** Locks a DO again for an order the courier turns out to have. False when it has an order by now. */
export async function lockAgain(db: CompanyDatabase, companyId: number, { doId, courier, orderRef }: { doId: string; courier: CourierCode; orderRef: string }): Promise<boolean> {
  const locked = await db
    .update(deliveryOrders)
    .set({ courier, courierOrderRef: orderRef })
    .where(and(oneOf(companyId, doId), isNull(deliveryOrders.courierOrderRef), isNull(deliveryOrders.trackingNo)))
    .returning({ id: deliveryOrders.id })
    .prepare('lock_again')
    .execute();
  return locked.length > 0;
}

/** A parcel the courier has and has not finished. */
export interface OpenParcel {
  doId: string;
  doStatus: DoStatus;
  courier: CourierCode;
  trackingNo: string;
}

/** Every parcel of the company that is not delivered or cancelled at the courier (D19). */
export async function findOpenParcels(db: CompanyDatabase, companyId: number): Promise<OpenParcel[]> {
  const rows = await db
    .select({ doId: deliveryOrders.id, doStatus: deliveryOrders.doStatus, courier: deliveryOrders.courier, trackingNo: deliveryOrders.trackingNo })
    .from(deliveryOrders)
    .where(
      and(
        eq(deliveryOrders.companyId, companyId),
        eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE),
        isNotNull(deliveryOrders.trackingNo),
        notInArray(deliveryOrders.courierStatus, [CourierStatus.DELIVERED, CourierStatus.CANCELLED]),
      ),
    )
    .orderBy(asc(deliveryOrders.id))
    .prepare('open_parcels')
    .execute();
  return rows.flatMap(({ doId, doStatus, courier, trackingNo }) => (courier === null || trackingNo === null ? [] : [{ doId, doStatus, courier, trackingNo }]));
}

const CONTACT_COURIER = ' Please contact the courier.';

/** What a cancelled DO shows once the courier turns out to have collected its parcel. Only a person can solve that. */
export const COLLECTED_AFTER_CANCEL = `This delivery order is cancelled, but the courier has already collected the parcel.${CONTACT_COURIER}`;

const HAS_LEFT = [DoStatus.IN_TRANSIT, DoStatus.SIGNED, DoStatus.DELIVERED];

/** What a DO shows once staff know that the ERP does not cancel it. When the parcel has left, the ERP never will, so only a person can solve that (D19). */
export const refusedCancelToldToStaff = ({ doStatus }: DeliveryOrderRow, text: string): string => (HAS_LEFT.includes(doStatus) ? `${text}${CONTACT_COURIER}` : text);

/**
 * The DOs whose booking stopped half way (D19): the courier did not say whether it has the order, or the ERP does not know everything yet.
 * A DO that already tells staff to contact the courier is left out, because only a person can solve that: the DO is cancelled and the parcel has left, or the courier order is cancelled and the parcel has left.
 */
export async function findUnfinishedDoIds(db: CompanyDatabase, companyId: number): Promise<string[]> {
  const openStatus = db
    .select({ id: statusEvents.id })
    .from(statusEvents)
    .where(and(eq(statusEvents.companyId, companyId), eq(statusEvents.deliveryOrderId, deliveryOrders.id), eq(statusEvents.trackingNo, deliveryOrders.trackingNo), isNull(statusEvents.processedAt)));
  const isUnfinished = or(isNull(deliveryOrders.trackingNo), eq(deliveryOrders.doStatus, DoStatus.DRAFT), isNotNull(deliveryOrders.lastErrorKind), exists(openStatus));
  const canGoOn = or(ne(deliveryOrders.doStatus, DoStatus.CANCELLED), isNull(deliveryOrders.lastErrorMessage), ne(deliveryOrders.lastErrorMessage, COLLECTED_AFTER_CANCEL));
  const canCancel = or(
    ne(deliveryOrders.courierStatus, CourierStatus.CANCELLED),
    notInArray(deliveryOrders.doStatus, HAS_LEFT),
    isNull(deliveryOrders.lastErrorMessage),
    notLike(deliveryOrders.lastErrorMessage, `%${CONTACT_COURIER}`),
  );
  const rows = await db
    .select({ id: deliveryOrders.id })
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), isNotNull(deliveryOrders.courierOrderRef), isUnfinished, canGoOn, canCancel))
    .orderBy(asc(deliveryOrders.id))
    .prepare('unfinished_dos')
    .execute();
  return rows.map(({ id }) => id);
}

/** The last attempt of each DO that has one, by DO id. */
export async function findLastAttempts(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<Map<string, LastAttempt>> {
  const rows = await db
    .selectDistinctOn([createAttempts.deliveryOrderId], {
      doId: createAttempts.deliveryOrderId,
      id: createAttempts.id,
      createdAt: createAttempts.createdAt,
      isRunning: sql<boolean>`(${createAttempts.outcome} = ${AttemptOutcome.NOT_SURE} AND ${createAttempts.errorMessage} IS NULL)`,
      ageSeconds: sql<number>`extract(epoch FROM now() - ${createAttempts.createdAt})::int`,
      secondsSinceAnswer: sql<number>`extract(epoch FROM now() - coalesce(${createAttempts.answeredAt}, ${createAttempts.createdAt}))::int`,
      outcome: createAttempts.outcome,
      request: createAttempts.request,
    })
    .from(createAttempts)
    .where(and(eq(createAttempts.companyId, companyId), inArray(createAttempts.deliveryOrderId, doIds)))
    .orderBy(createAttempts.deliveryOrderId, desc(createAttempts.createdAt))
    .prepare('last_create_attempts')
    .execute();
  return new Map(rows.map(({ doId, ...attempt }) => [doId, attempt]));
}

/** An attempt the courier never gave a clear answer to. */
export interface UncertainAttempt {
  id: string;
  doId: string;
  createdAt: Date;
  request: SentOrder | null;
}

/** Every attempt of these DOs that may have made an order at the courier, oldest first. */
export function findUncertainAttempts(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<UncertainAttempt[]> {
  return db
    .select({ id: createAttempts.id, doId: createAttempts.deliveryOrderId, createdAt: createAttempts.createdAt, request: createAttempts.request })
    .from(createAttempts)
    .where(and(eq(createAttempts.companyId, companyId), inArray(createAttempts.deliveryOrderId, doIds), eq(createAttempts.outcome, AttemptOutcome.NOT_SURE)))
    .orderBy(asc(createAttempts.createdAt), asc(createAttempts.id))
    .prepare('uncertain_attempts')
    .execute();
}

/** Locks the DOs in one fixed order. Call it before a transaction changes several, so that two people pressing together wait and never deadlock. */
export async function lockDeliveryOrders(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<void> {
  await db
    .select({ id: deliveryOrders.id })
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), inArray(deliveryOrders.id, doIds)))
    .orderBy(asc(deliveryOrders.id))
    .for('update')
    .prepare('lock_delivery_orders')
    .execute();
}

/** Saves what staff filled in on a draft that no courier has. False when the DO is anything else. */
export async function saveParcelDetails(db: CompanyDatabase, companyId: number, doId: string, courier: CourierCode, details: ParcelDetails): Promise<boolean> {
  const saved = await db
    .update(deliveryOrders)
    .set({ courier, ...details })
    .where(and(oneOf(companyId, doId), isFreeDraft))
    .returning({ id: deliveryOrders.id })
    .prepare('save_parcel_details')
    .execute();
  return saved.length > 0;
}

/** Shows on the DO why it could not be sent, when no courier was asked. */
export async function saveProblem(db: CompanyDatabase, companyId: number, doId: string, problem: { kind: CourierErrorKind; message: string }): Promise<void> {
  await db
    .update(deliveryOrders)
    .set(errorColumns(problem.kind, problem.message))
    .where(and(oneOf(companyId, doId), isFreeDraft))
    .prepare('save_parcel_problem')
    .execute();
}

/** An attempt that is saved and may now go to the courier. */
export interface ClaimedOrder {
  doId: string;
  attemptId: string;
  order: CourierOrder;
  request: SentOrder;
}

/**
 * Takes the drafts that no other request is booking, and saves the exact order of each as an attempt, before the courier is asked (D24).
 * The DO shows `notConfirmedYet` until the courier answers, so a run that is cut off here leaves a red row.
 * `orderFor` builds the order from the locked row, or names what is wrong with it. A DO in neither list was taken by someone else.
 */
export async function claimDrafts(
  db: CompanyDatabase,
  claim: {
    companyId: number;
    doIds: string[];
    courier: CourierCode;
    pickupSlot: PickupSlot;
    attemptedBy: number;
    notConfirmedYet: string;
    orderFor: (row: DeliveryOrderRow) => { order: CourierOrder } | { problem: string };
  },
): Promise<{ claimed: ClaimedOrder[]; refused: { doId: string; problem: string }[] }> {
  const { companyId, doIds, courier, pickupSlot, attemptedBy, notConfirmedYet, orderFor } = claim;
  const rows = await db
    .select()
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE), inArray(deliveryOrders.id, doIds), isFreeDraft))
    .orderBy(asc(deliveryOrders.id))
    .for('update')
    .prepare('lock_drafts')
    .execute();
  const claimed: ClaimedOrder[] = [];
  const refused: { doId: string; problem: string }[] = [];
  for (const row of rows) {
    const built = orderFor(row);
    if ('problem' in built) {
      refused.push({ doId: row.id, problem: built.problem });
      continue;
    }
    const { start, end } = built.order.pickupSlot;
    const request = { ...built.order, pickupSlot: { start: start.toISOString(), end: end.toISOString() }, returnWarehouseId: row.returnWarehouseId };
    claimed.push({ doId: row.id, attemptId: crypto.randomUUID(), order: built.order, request });
  }
  const saveClaim = async ({ doId, attemptId, order, request }: ClaimedOrder) => {
    await db
      .update(deliveryOrders)
      .set({ courier, courierOrderRef: order.orderRef, pickupSlotStart: pickupSlot.start, pickupSlotEnd: pickupSlot.end, ...errorColumns(CourierErrorKind.SYSTEM, notConfirmedYet) })
      .where(oneOf(companyId, doId))
      .prepare('claim_draft')
      .execute();
    await db
      .insert(createAttempts)
      .values({ id: attemptId, companyId, deliveryOrderId: doId, courier, orderRef: order.orderRef, attemptedBy, outcome: AttemptOutcome.NOT_SURE, request })
      .prepare('save_create_attempt')
      .execute();
  };
  await Promise.all(claimed.map(saveClaim));
  return { claimed, refused };
}

/** A courier order that exists. A fee the courier did not say is null. */
export interface ExistingOrder {
  trackingNo: string;
  trackingUrl: string | null;
  status: CourierStatus;
  statusCode: string | null;
  statusAt: Date | null;
  bookedAt: Date;
  feeEstimateSen: number | null;
}

/** What the DO keeps of the order the courier really has. An empty slot means nobody knows when it picks up. */
export type SavedOrderDetails = Partial<Pick<DeliveryOrderRow, 'weightG' | 'lengthMm' | 'widthMm' | 'heightMm' | 'declaredValueSen' | 'returnWarehouseId' | 'pickupSlotStart' | 'pickupSlotEnd'>>;

/**
 * Saves that the courier has the order. An answer that was saved before is kept.
 * The DO shows `erpNotUpdated` until `clearErrors`, so a run that is cut off here leaves a red row.
 * `details` is what to change on the DO because the courier's order was not made just now.
 */
export async function saveBooked(
  db: CompanyDatabase,
  companyId: number,
  saved: { doId: string; attemptId: string | null; order: ExistingOrder; reply: unknown; erpNotUpdated: string; details: SavedOrderDetails },
): Promise<void> {
  const { trackingNo, trackingUrl, status, statusCode, statusAt, bookedAt, feeEstimateSen } = saved.order;
  await db
    .update(deliveryOrders)
    .set({ trackingNo, trackingUrl, courierStatus: status, courierStatusCode: statusCode, courierStatusAt: statusAt, bookedAt, feeEstimateSen, ...errorColumns(CourierErrorKind.SYSTEM, saved.erpNotUpdated), ...saved.details })
    .where(and(oneOf(companyId, saved.doId), isNotNull(deliveryOrders.courierOrderRef), isNull(deliveryOrders.trackingNo)))
    .prepare('save_booked')
    .execute();
  if (saved.attemptId === null) return;
  await db
    .update(createAttempts)
    .set({ outcome: AttemptOutcome.OK, errorCode: null, errorMessage: null, reply: saved.reply, answeredAt: sql`now()` })
    .where(and(eq(createAttempts.companyId, companyId), eq(createAttempts.id, saved.attemptId)))
    .prepare('attempt_ok')
    .execute();
}

/** Keeps the address of the courier's own page of the parcel. A courier that gives none leaves the one that is there. */
export async function saveTrackingUrl(db: CompanyDatabase, companyId: number, doId: string, trackingUrl: string | null): Promise<void> {
  if (trackingUrl === null) return;
  await db
    .update(deliveryOrders)
    .set({ trackingUrl })
    .where(and(oneOf(companyId, doId), sql`${deliveryOrders.trackingUrl} IS DISTINCT FROM ${trackingUrl}`))
    .prepare('save_tracking_url')
    .execute();
}

/** Closes attempts that made nothing, because the courier already had an order from an earlier one. */
export async function closeAttempts(db: CompanyDatabase, companyId: number, attemptIds: string[], message: string): Promise<void> {
  await db
    .update(createAttempts)
    .set({ outcome: AttemptOutcome.SYSTEM_ERROR, errorMessage: message, answeredAt: sql`coalesce(${createAttempts.answeredAt}, now())` })
    .where(and(eq(createAttempts.companyId, companyId), inArray(createAttempts.id, attemptIds)))
    .prepare('close_attempts')
    .execute();
}

/** Saves that the courier surely has no order: the DO is a plain draft again. */
export async function saveNotBooked(db: CompanyDatabase, companyId: number, attempt: { doId: string; attemptId: string; failure: CourierFailure }): Promise<void> {
  const { doId, attemptId, failure } = attempt;
  const outcome = failure.kind === CourierErrorKind.DATA ? AttemptOutcome.DATA_ERROR : AttemptOutcome.SYSTEM_ERROR;
  await db
    .update(createAttempts)
    .set({ outcome, errorCode: failure.rawCode, errorMessage: failure.message, reply: failure.rawReply, answeredAt: sql`now()` })
    .where(and(eq(createAttempts.companyId, companyId), eq(createAttempts.id, attemptId)))
    .prepare('attempt_failed')
    .execute();
  await db
    .update(deliveryOrders)
    .set({ courierOrderRef: null, ...errorColumns(failure.kind, failure.message) })
    .where(and(oneOf(companyId, doId), isNull(deliveryOrders.trackingNo)))
    .prepare('save_not_booked')
    .execute();
}

/** Saves that the courier did not say. The DO stays locked by its order ref (D17). */
export async function saveNotSure(
  db: CompanyDatabase,
  companyId: number,
  attempt: { doId: string; attemptId: string; failure: CourierFailure; messageForStaff: string },
): Promise<void> {
  const { doId, attemptId, failure, messageForStaff } = attempt;
  await db
    .update(createAttempts)
    .set({ errorCode: failure.rawCode, errorMessage: failure.message, reply: failure.rawReply, answeredAt: sql`now()` })
    .where(and(eq(createAttempts.companyId, companyId), eq(createAttempts.id, attemptId)))
    .prepare('attempt_not_sure')
    .execute();
  await db
    .update(deliveryOrders)
    .set(errorColumns(CourierErrorKind.SYSTEM, messageForStaff))
    .where(and(oneOf(companyId, doId), isNull(deliveryOrders.trackingNo)))
    .prepare('save_not_sure')
    .execute();
}

/**
 * Unlocks a DO the courier has no order for, whatever the ERP did with it since, unless someone has tried again since `attemptId`.
 * A draft shows `needsSlot` from the same moment, so a run that is cut off here leaves a red row.
 */
export async function releaseDraft(db: CompanyDatabase, companyId: number, released: { doId: string; attemptId: string | null; needsSlot: string }): Promise<boolean> {
  const { doId, attemptId, needsSlot } = released;
  const isUncertain = and(isNotNull(deliveryOrders.courierOrderRef), isNull(deliveryOrders.trackingNo));
  const [locked] = await db
    .select({ doStatus: deliveryOrders.doStatus })
    .from(deliveryOrders)
    .where(and(oneOf(companyId, doId), isUncertain))
    .for('update')
    .prepare('lock_uncertain')
    .execute();
  const last = (await findLastAttempts(db, companyId, [doId])).get(doId);
  if (locked === undefined || (last?.id ?? null) !== attemptId) return false;
  await db
    .update(deliveryOrders)
    .set({ courierOrderRef: null, ...(locked.doStatus === DoStatus.DRAFT ? errorColumns(CourierErrorKind.DATA, needsSlot) : NO_ERROR) })
    .where(oneOf(companyId, doId))
    .prepare('release_draft')
    .execute();
  return true;
}

/** The ERP is up to date, so nothing is wrong any more. */
export async function clearErrors(db: CompanyDatabase, companyId: number, doIds: string[]): Promise<void> {
  await lockDeliveryOrders(db, companyId, doIds);
  await db
    .update(deliveryOrders)
    .set(NO_ERROR)
    .where(and(eq(deliveryOrders.companyId, companyId), inArray(deliveryOrders.id, doIds)))
    .prepare('clear_errors')
    .execute();
}

/** Shows on a booked DO that a step after the booking is not done. */
export async function saveUnfinished(db: CompanyDatabase, companyId: number, doIds: string[], message: string): Promise<void> {
  await db
    .update(deliveryOrders)
    .set(errorColumns(CourierErrorKind.SYSTEM, message))
    .where(and(eq(deliveryOrders.companyId, companyId), inArray(deliveryOrders.id, doIds)))
    .prepare('save_unfinished')
    .execute();
}

/** Shows on a booked DO that the ERP is behind. A text that is there already says why, so it stays. */
export async function saveErpBehind(db: CompanyDatabase, companyId: number, doId: string, message: string): Promise<void> {
  await db
    .update(deliveryOrders)
    .set(errorColumns(CourierErrorKind.SYSTEM, message))
    .where(and(oneOf(companyId, doId), isNull(deliveryOrders.lastErrorKind)))
    .prepare('save_erp_behind')
    .execute();
}

/** Saves that staff want this order cancelled, before the courier hears it. The DO shows `notSure` until the courier answers. */
export async function askToCancel(db: CompanyDatabase, companyId: number, asked: { doId: string; by: number; reason: string; notSure: string }): Promise<void> {
  await db
    .update(deliveryOrders)
    .set({ cancelledBy: asked.by, cancelReason: asked.reason, ...errorColumns(CourierErrorKind.SYSTEM, asked.notSure) })
    .where(oneOf(companyId, asked.doId))
    .prepare('ask_to_cancel')
    .execute();
}

/** Forgets that staff wanted this order cancelled, because the courier does not do it. The DO shows why until staff know it. */
export async function forgetCancel(db: CompanyDatabase, companyId: number, doId: string, why: string): Promise<void> {
  await db
    .update(deliveryOrders)
    .set({ cancelledBy: null, cancelReason: null, ...errorColumns(CourierErrorKind.SYSTEM, why) })
    .where(oneOf(companyId, doId))
    .prepare('forget_cancel')
    .execute();
}

/** Saves that the courier order is cancelled, and why. `by` is null when the TMS did it by itself. */
export async function saveCancelled(db: CompanyDatabase, companyId: number, cancelled: { doId: string; by: number | null; reason: string }): Promise<void> {
  await db
    .update(deliveryOrders)
    .set({ courierStatus: CourierStatus.CANCELLED, courierStatusAt: sql`now()`, cancelledAt: sql`now()`, cancelledBy: cancelled.by, cancelReason: cancelled.reason })
    .where(oneOf(companyId, cancelled.doId))
    .prepare('save_cancelled')
    .execute();
}

/** The last attempt that worked, which starts a new outage for the IT bell. Null when none has. */
export async function findLastGoodAttempt(db: CompanyDatabase, companyId: number, courier: CourierCode): Promise<string | null> {
  const [last] = await db
    .select({ id: createAttempts.id })
    .from(createAttempts)
    .where(and(eq(createAttempts.companyId, companyId), eq(createAttempts.courier, courier), eq(createAttempts.outcome, AttemptOutcome.OK)))
    .orderBy(desc(createAttempts.createdAt), desc(createAttempts.id))
    .limit(1)
    .prepare('last_good_attempt')
    .execute();
  return last?.id ?? null;
}

/** Records that IT was told about these attempts. */
export async function saveItTold(db: CompanyDatabase, companyId: number, attemptIds: string[]): Promise<void> {
  await db
    .update(createAttempts)
    .set({ itToldAt: sql`now()` })
    .where(and(eq(createAttempts.companyId, companyId), inArray(createAttempts.id, attemptIds)))
    .prepare('save_it_told')
    .execute();
}
