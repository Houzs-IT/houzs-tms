import { Buffer } from 'node:buffer';
import { Hono } from 'hono';
import { CourierNeed } from '../auth/access';
import { requireCourierAccess } from '../auth/middleware';
import { chunksOf } from '../chunks';
import { CompanyCouriers, shownCourier, type CourierBindings } from '../courier/company-couriers';
import { CourierErrorKind, CourierStatus, type Courier, type CourierCode, type Labels } from '../courier/courier';
import { parsedJson } from '../courier/json';
import { companyDatabase } from '../db/client';
import { findDeliveryOrders, type DeliveryOrderRow } from '../db/courier-orders';
import { PostgresFakeOrderStore } from '../db/fake-courier-store';
import { DoStatus } from '../db/schema';
import type { ConnectedEnv } from './connections';
import { ApiErrorCode, NOT_AVAILABLE } from './errors';
import { readLabelRequest } from './labels-body';

interface LabelEnv extends ConnectedEnv {
  Bindings: ConnectedEnv['Bindings'] & CourierBindings;
}

interface BookedDo {
  doId: string;
  trackingNo: string;
  courier: CourierCode;
}

function bookedDo(row: DeliveryOrderRow | undefined): BookedDo | { reason: string } {
  if (row === undefined) return { reason: 'This delivery order was not found.' };
  const { id, doStatus, courierStatus, courier, trackingNo, courierOrderRef } = row;
  if (doStatus === DoStatus.CANCELLED || courierStatus === CourierStatus.CANCELLED) return { reason: 'This parcel is cancelled, so it has no label.' };
  if (courier !== null && trackingNo !== null) return { doId: id, trackingNo, courier };
  if (courierOrderRef !== null) return { reason: 'The courier has not confirmed this order yet. Please try again in a few minutes.' };
  return { reason: 'This parcel has no tracking number yet. Book it with the courier first.' };
}

function logForIt(courier: CourierCode, parcels: BookedDo[], failures: Labels['failures']): void {
  const bySystemFailure = Map.groupBy(
    failures.filter(({ failure }) => failure.kind === CourierErrorKind.SYSTEM),
    ({ failure }) => failure.message,
  );
  for (const [reason, group] of bySystemFailure) {
    const trackingNos = new Set(group.map(({ trackingNo }) => trackingNo));
    const doIds = parcels.filter(({ trackingNo }) => trackingNos.has(trackingNo)).map(({ doId }) => doId);
    console.error({ event: 'labels-failed', courier, rawCode: group[0]?.failure.rawCode ?? null, reason, doIds });
  }
}

async function labelsFrom(courier: Courier, parcels: BookedDo[]) {
  const { file, failures } = await courier.labels(parcels.map(({ trackingNo }) => trackingNo));
  logForIt(courier.code, parcels, failures);
  const reasons = new Map(failures.map(({ trackingNo, failure }) => [trackingNo, failure.message]));
  const doIds = parcels.filter(({ trackingNo }) => !reasons.has(trackingNo)).map(({ doId }) => doId);
  const refused = parcels.flatMap(({ doId, trackingNo }) => {
    const reason = reasons.get(trackingNo);
    return reason === undefined ? [] : [{ doId, reason }];
  });
  const files = file === null ? [] : [{ courier: shownCourier(courier.code), contentType: file.contentType, base64: Buffer.from(file.bytes).toString('base64'), doIds }];
  return { files, refused };
}

async function labelsOf(couriers: CompanyCouriers, code: CourierCode, parcels: BookedDo[]) {
  const courier = couriers.withCode(code);
  if (courier === null) return [{ files: [], refused: parcels.map(({ doId }) => ({ doId, reason: NOT_AVAILABLE })) }];
  return Promise.all(chunksOf(parcels, courier.limits.maxLabelsPerFile).map((batch) => labelsFrom(courier, batch)));
}

export const labelRoutes = new Hono<LabelEnv>();

labelRoutes.post('/', requireCourierAccess(CourierNeed.VIEW), async (c) => {
  const reading = readLabelRequest(parsedJson(await c.req.text()));
  if ('problems' in reading) return c.json({ error: ApiErrorCode.INVALID_BODY, message: reading.problems.join(' ') }, 400);
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: NOT_AVAILABLE }, 503);

  const companyId = c.get('companyId');
  const companyCode = c.get('user').companies.find(({ id }) => id === companyId)?.code ?? '';
  const inCompany = companyDatabase(database.connectionString, companyId);
  const couriers = new CompanyCouriers({ bindings: c.env, companyCode, fakeOrders: new PostgresFakeOrderStore(inCompany, companyId) });

  const found = await inCompany((db) => findDeliveryOrders(db, companyId, reading.doIds));
  const rows = new Map(found.map((row) => [row.id, row]));
  const checked = reading.doIds.map((doId) => ({ doId, parcel: bookedDo(rows.get(doId)) }));
  const byCourier = Map.groupBy(
    checked.flatMap(({ parcel }) => ('reason' in parcel ? [] : [parcel])),
    ({ courier }) => courier,
  );
  const answers = (await Promise.all([...byCourier].map(([code, parcels]) => labelsOf(couriers, code, parcels)))).flat();
  const reasons = new Map(answers.flatMap(({ refused }) => refused.map(({ doId, reason }) => [doId, reason])));
  return c.json({
    files: answers.flatMap(({ files }) => files),
    notPrinted: checked.flatMap(({ doId, parcel }) => {
      const message = 'reason' in parcel ? parcel.reason : reasons.get(doId);
      return message === undefined ? [] : [{ doId, doNumber: rows.get(doId)?.doNumber ?? null, message }];
    }),
  });
});
