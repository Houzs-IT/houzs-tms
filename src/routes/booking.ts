import { waitUntil } from 'cloudflare:workers';
import { Hono, type Context } from 'hono';
import { CourierNeed } from '../auth/access';
import { requireCourierAccess } from '../auth/middleware';
import { bookParcels, type BookingContext } from '../booking/book-parcels';
import { tellIt } from '../booking/tell-it';
import { COURIER_NAMES, CompanyCouriers, type CourierBindings, type ShownCourier } from '../courier/company-couriers';
import { CourierErrorKind, Outcome, type Courier } from '../courier/courier';
import { parsedJson } from '../courier/json';
import { weightAndSizeProblems } from '../courier/parcel-problems';
import { companyDatabase } from '../db/client';
import { saveParcelDetails } from '../db/courier-orders';
import { findCourierSettings } from '../db/courier-settings';
import { PostgresFakeOrderStore } from '../db/fake-courier-store';
import { ErpFailure, isUuid, type ErpDraft } from '../erp/client';
import { parcelProblem, readBooking, readNewParcels, type NewParcel } from './booking-body';
import { connections, erpFailureJson, type ConnectedEnv } from './connections';
import { ApiErrorCode, NOT_AVAILABLE, errorForLog } from './errors';

interface BookingEnv extends ConnectedEnv {
  Bindings: ConnectedEnv['Bindings'] & CourierBindings;
}

function bookingContext(c: Context<BookingEnv>): BookingContext | { missing: ApiErrorCode } {
  const companyId = c.get('companyId');
  const { uid: userId, companies } = c.get('user');
  const companyCode = companies.find(({ id }) => id === companyId)?.code ?? '';
  const connected = connections(c);
  if ('missing' in connected) return connected;
  const inCompany = companyDatabase(connected.connectionString, companyId);
  const couriers = new CompanyCouriers({ bindings: c.env, companyCode, fakeOrders: new PostgresFakeOrderStore(inCompany, companyId) });
  if (couriers.active.length === 0) return { missing: ApiErrorCode.COURIER_NOT_AVAILABLE };
  return { companyId, userId, inCompany, erp: connected.erp, couriers };
}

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
  const context = bookingContext(c);
  if ('missing' in context) return c.json({ error: context.missing, message: NOT_AVAILABLE }, 503);
  return c.json({ couriers: await Promise.all(context.couriers.active.map((code) => slotsOf(context, code))) });
});

bookingRoutes.post('/parcels', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const context = bookingContext(c);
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
    reading.parcels.map(({ warehouseId, lines }) => ({ warehouseId, lines })),
    key,
  );
  if (!created.ok) {
    if (created.failure === ErpFailure.DECLINED) return c.json({ error: ApiErrorCode.PARCELS_REFUSED, message: created.message }, 409);
    return c.json(erpFailureJson(created.failure, 'The ERP did not answer. Please try again.'), 503);
  }
  const saved = await saveDetails(context, courier, created.value, reading.parcels);
  return c.json({ parcels: created.value.map((draft) => ({ ...draft, detailsSaved: saved.has(draft.doId) })) }, 201);
});

bookingRoutes.post('/parcels/book', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const context = bookingContext(c);
  if ('missing' in context) return c.json({ error: context.missing, message: NOT_AVAILABLE }, 503);
  const reading = readBooking(parsedJson(await c.req.text()), context.couriers.active);
  if ('problems' in reading) return c.json({ error: ApiErrorCode.INVALID_BODY, message: reading.problems.join(' ') }, 400);
  const courier = context.couriers.forNewOrders(reading.courier);
  if (courier === null) return c.json({ error: ApiErrorCode.COURIER_NOT_AVAILABLE, message: NOT_AVAILABLE }, 503);
  const booking = bookParcels(context, { courier, pickupSlot: reading.pickupSlot, parcels: reading.parcels });
  waitUntil(booking);
  const answer = await booking;
  if (!answer.ok) return c.json(erpFailureJson(answer.failure, 'The ERP did not answer. Nothing was sent to the courier. Please try again.'), 503);
  return c.json({ parcels: answer.value });
});
