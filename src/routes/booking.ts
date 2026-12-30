import { waitUntil } from 'cloudflare:workers';
import { Hono, type Context } from 'hono';
import { CourierNeed } from '../auth/access';
import { requireCourierAccess } from '../auth/middleware';
import { bookingContextFor, type BookingContext } from '../booking/context';
import { CancelRefusal, cancelParcel } from '../booking/cancel-parcel';
import { queueBookingJob, runBookingJob, WhenBusy, type BookingQueueBindings } from '../booking/jobs';
import { tellIt } from '../booking/tell-it';
import { COURIER_NAMES, SHOWN_COURIERS, type CourierBindings, type ShownCourier } from '../courier/company-couriers';
import { CourierErrorKind, Outcome, type Courier } from '../courier/courier';
import { parsedJson } from '../courier/json';
import { weightAndSizeProblems } from '../courier/parcel-problems';
import { findBookingJob, type BookingJobRow } from '../db/booking-jobs';
import { lockDeliveryOrders, saveParcelDetails } from '../db/courier-orders';
import { findCourierSettings } from '../db/courier-settings';
import { ErpCalls } from '../erp/calls';
import { ErpFailure, isUuid, type ErpDraft } from '../erp/client';
import { estimateFees } from '../fees/estimate';
import { MarkRefusal, markPickedUp } from '../packing/mark-picked-up';
import { parcelProblem, readBooking, readCancel, readFeeEstimates, readMarkPickedUp, readNewParcels, type NewParcel } from './booking-body';
import { erpFailureJson, type ConnectedEnv } from './connections';
import { ApiErrorCode, NOT_AVAILABLE, errorForLog } from './errors';

interface BookingEnv extends ConnectedEnv {
  Bindings: ConnectedEnv['Bindings'] & CourierBindings & BookingQueueBindings;
}

function contextOf(c: Context<BookingEnv>): BookingContext | { missing: ApiErrorCode } {
  const companyId = c.get('companyId');
  const { uid: userId, companies } = c.get('user');
  const companyCode = companies.find(({ id }) => id === companyId)?.code ?? '';
  return bookingContextFor(c.env, { companyId, companyCode, actor: userId }, new ErpCalls());
}

function contextForNewOrders(c: Context<BookingEnv>): BookingContext | { missing: ApiErrorCode } {
  const context = contextOf(c);
  return 'missing' in context || context.couriers.active.length > 0 ? context : { missing: ApiErrorCode.COURIER_NOT_AVAILABLE };
}

const CANCEL_REFUSALS = {
  [CancelRefusal.NOT_FOUND]: { status: 404, error: ApiErrorCode.PARCEL_NOT_FOUND, message: 'This delivery order was not found.' },
  [CancelRefusal.NO_COURIER_ORDER]: { status: 409, error: ApiErrorCode.NO_COURIER_ORDER, message: 'This parcel has no courier order. Cancel the delivery order in the ERP.' },
  [CancelRefusal.ORDER_NOT_CONFIRMED]: { status: 409, error: ApiErrorCode.PARCEL_BUSY, message: 'The courier has not confirmed this order yet. Please try again in a few minutes.' },
  [CancelRefusal.BUSY]: { status: 409, error: ApiErrorCode.PARCEL_BUSY, message: 'Someone else is working on this parcel. Please try again in a moment.' },
} as const;

const MARK_REFUSALS = {
  [MarkRefusal.NOT_FOUND]: { status: 404, error: ApiErrorCode.PARCEL_NOT_FOUND },
  [MarkRefusal.NOT_ALLOWED]: { status: 409, error: ApiErrorCode.CANNOT_MARK_PICKED_UP },
  [MarkRefusal.BUSY]: { status: 409, error: ApiErrorCode.PARCEL_BUSY },
} as const;

const jobJson = ({ id, finishedAt, results }: Pick<BookingJobRow, 'id' | 'finishedAt' | 'results'>) => ({ jobId: id, finishedAt, parcels: results ?? [] });

async function slotsOf(context: BookingContext, code: ShownCourier) {
  const base = { code, name: COURIER_NAMES[code] };
  const courier = context.couriers.forNewOrders(code);
  if (courier === null) return { ...base, pickupSlots: [], problem: NOT_AVAILABLE };
  const slots = await courier.pickupSlots();
  if (slots.outcome === Outcome.OK) return { ...base, pickupSlots: slots.value, problem: null };
  const { kind, message } = slots.failure;
  if (kind === CourierErrorKind.SYSTEM) await tellIt(context, { courier: courier.code, reason: message, attemptIds: [] });
  return { ...base, pickupSlots: [], problem: message };
}

async function problemsOf(context: BookingContext, courier: Courier, parcels: NewParcel[]): Promise<string[]> {
  const rows = await context.inCompany((db) => findCourierSettings(db, context.companyId));
  const withSender = new Set(rows.map(({ warehouseId }) => warehouseId));
  return parcels.flatMap(({ warehouseId, details }, index) => {
    const problems = weightAndSizeProblems(details, courier.limits);
    if (!withSender.has(warehouseId)) problems.push('The sending warehouse has no sender details. Fill them in on the courier settings page.');
    if (!withSender.has(details.returnWarehouseId)) problems.push('The return warehouse has no sender details. Fill them in on the courier settings page.');
    return problems.length === 0 ? [] : [parcelProblem(index, problems)];
  });
}

async function saveDetails({ inCompany, companyId }: BookingContext, courier: Courier, drafts: ErpDraft[], parcels: NewParcel[]): Promise<Set<string>> {
  try {
    return await inCompany(async (db) => {
      await lockDeliveryOrders(
        db,
        companyId,
        drafts.map(({ doId }) => doId),
      );
      const results = drafts.map(async ({ doId, index }) => {
        const details = parcels[index]?.details;
        return details !== undefined && (await saveParcelDetails(db, companyId, doId, courier.code, details)) ? [doId] : [];
      });
      return new Set((await Promise.all(results)).flat());
    });
  } catch (error) {
    console.error({ event: 'parcel-details-not-saved', ...(error instanceof Error ? errorForLog(error) : { reason: String(error) }) });
    return new Set();
  }
}

export const bookingRoutes = new Hono<BookingEnv>();

bookingRoutes.get('/couriers', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const context = contextForNewOrders(c);
  if ('missing' in context) return c.json({ error: context.missing, message: NOT_AVAILABLE }, 503);
  return c.json({ couriers: await Promise.all(context.couriers.active.map((code) => slotsOf(context, code))) });
});

bookingRoutes.post('/parcels/fee-estimates', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const context = contextForNewOrders(c);
  if ('missing' in context) return c.json({ error: context.missing, message: NOT_AVAILABLE }, 503);
  const reading = readFeeEstimates(parsedJson(await c.req.text()), context.couriers.active);
  if ('problems' in reading) return c.json({ error: ApiErrorCode.INVALID_BODY, message: reading.problems.join(' ') }, 400);
  const courier = context.couriers.forNewOrders(reading.courier);
  if (courier === null) return c.json({ error: ApiErrorCode.COURIER_NOT_AVAILABLE, message: NOT_AVAILABLE }, 503);
  return c.json({ estimates: await estimateFees(context, courier, reading.parcels) });
});

bookingRoutes.post('/parcels', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const context = contextForNewOrders(c);
  if ('missing' in context) return c.json({ error: context.missing, message: NOT_AVAILABLE }, 503);
  const key = c.req.header('Idempotency-Key') ?? '';
  if (!isUuid(key)) return c.json({ error: ApiErrorCode.INVALID_BODY, message: 'The Idempotency-Key header must be a UUID.' }, 400);
  const reading = readNewParcels(parsedJson(await c.req.text()), context.couriers.active);
  if ('problems' in reading) return c.json({ error: ApiErrorCode.INVALID_BODY, message: reading.problems.join(' ') }, 400);
  const courier = context.couriers.forNewOrders(reading.courier);
  if (courier === null) return c.json({ error: ApiErrorCode.COURIER_NOT_AVAILABLE, message: NOT_AVAILABLE }, 503);
  const problems = await problemsOf(context, courier, reading.parcels);
  if (problems.length > 0) return c.json({ error: ApiErrorCode.INVALID_BODY, message: problems.join(' ') }, 400);

  const created = await context.erp.createDrafts(
    reading.parcels.map(({ warehouseId, lines, addressSoNumber }) => ({ warehouseId, lines, addressSoNumber })),
    key,
  );
  if (!created.ok) {
    if (created.failure === ErpFailure.DECLINED) return c.json({ error: ApiErrorCode.PARCELS_REFUSED, message: created.message, addressesDiffer: created.addressesDiffer }, 409);
    return c.json(erpFailureJson(created.failure, 'The ERP did not answer. Please try again.'), 503);
  }
  const saved = await saveDetails(context, courier, created.value, reading.parcels);
  return c.json({ parcels: created.value.map((draft) => ({ ...draft, detailsSaved: saved.has(draft.doId) })) }, 201);
});

bookingRoutes.post('/parcels/book', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const context = contextOf(c);
  if ('missing' in context) return c.json({ error: context.missing, message: NOT_AVAILABLE }, 503);
  const reading = readBooking(parsedJson(await c.req.text()), SHOWN_COURIERS);
  if ('problems' in reading) return c.json({ error: ApiErrorCode.INVALID_BODY, message: reading.problems.join(' ') }, 400);
  const { jobId, isQueued } = await queueBookingJob(context, c.env, { userId: c.get('user').uid, request: reading });
  if (isQueued) return c.json(jobJson({ id: jobId, finishedAt: null, results: null }), 202);
  const running = runBookingJob(context, jobId, WhenBusy.SAY_SO);
  waitUntil(running.catch(() => null));
  return c.json(jobJson((await running) ?? { id: jobId, finishedAt: null, results: null }));
});

bookingRoutes.post('/parcels/cancel', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const context = contextOf(c);
  if ('missing' in context) return c.json({ error: context.missing, message: NOT_AVAILABLE }, 503);
  const reading = readCancel(parsedJson(await c.req.text()));
  if ('problem' in reading) return c.json({ error: ApiErrorCode.INVALID_BODY, message: reading.problem }, 400);
  const running = cancelParcel(context, { ...reading, userId: c.get('user').uid });
  waitUntil(running.catch(() => null));
  const answer = await running;
  if (!('refusal' in answer)) return c.json(answer);
  const { status, error, message } = CANCEL_REFUSALS[answer.refusal];
  return c.json({ error, message }, status);
});

bookingRoutes.post('/parcels/mark-picked-up', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const context = contextOf(c);
  if ('missing' in context) return c.json({ error: context.missing, message: NOT_AVAILABLE }, 503);
  const reading = readMarkPickedUp(parsedJson(await c.req.text()));
  if ('problem' in reading) return c.json({ error: ApiErrorCode.INVALID_BODY, message: reading.problem }, 400);
  const running = markPickedUp(context, { ...reading, userId: c.get('user').uid });
  waitUntil(running.catch(() => null));
  const answer = await running;
  if (!('refusal' in answer)) return c.json(answer);
  const { status, error } = MARK_REFUSALS[answer.refusal];
  return c.json({ error, message: answer.message }, status);
});

bookingRoutes.get('/parcels/bookings/:jobId', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const context = contextOf(c);
  if ('missing' in context) return c.json({ error: context.missing, message: NOT_AVAILABLE }, 503);
  const jobId = c.req.param('jobId');
  const job = isUuid(jobId) ? await context.inCompany((db) => findBookingJob(db, context.companyId, jobId)) : null;
  if (job === null) return c.json({ error: ApiErrorCode.BOOKING_NOT_FOUND, message: 'This booking was not found.' }, 404);
  return c.json(jobJson(job));
});
