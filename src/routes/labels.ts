import { Buffer } from 'node:buffer';
import { Hono } from 'hono';
import { CourierNeed } from '../auth/access';
import { requireCourierAccess } from '../auth/middleware';
import { isCancelAsked } from '../booking/cancel-words';
import { chunksOf } from '../chunks';
import { COURIER_NAMES, CompanyCouriers, shownCourier, type CourierBindings, type ShownCourier } from '../courier/company-couriers';
import { CourierErrorKind, CourierStatus, type Courier, type CourierCode, type Labels } from '../courier/courier';
import { parsedJson } from '../courier/json';
import { malaysiaDate } from '../courier/malaysia-time';
import { companyDatabase } from '../db/client';
import { findDeliveryOrders, type DeliveryOrderRow } from '../db/courier-orders';
import { PostgresFakeOrderStore } from '../db/fake-courier-store';
import { DoStatus } from '../db/schema';
import { ErpCalls } from '../erp/calls';
import { erpClientFrom, type ErpClient } from '../erp/client';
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

interface NoLabel {
  reason: string;
  canPrintAnyway: boolean;
}

const noLabel = (reason: string): NoLabel => ({ reason, canPrintAnyway: false });

const noLabelFrom = (reason: string | undefined): NoLabel | null => (reason === undefined ? null : noLabel(reason));

function mayStillBeCancelled(row: DeliveryOrderRow, courier: CourierCode): NoLabel | null {
  const name = COURIER_NAMES[shownCourier(courier)];
  if (isCancelAsked(row)) return { reason: `Staff asked to cancel this parcel, but ${name} has not confirmed it yet. If ${name} does, this parcel will be cancelled.`, canPrintAnyway: true };
  if (row.doStatus !== DoStatus.DRAFT) return null;
  return { reason: `${name} has this order, but the ERP is not updated yet. If the ERP says the goods are gone, this parcel will be cancelled.`, canPrintAnyway: true };
}

function bookedDo(row: DeliveryOrderRow | undefined, printAnyway: boolean): BookedDo | NoLabel {
  if (row === undefined) return noLabel('This delivery order was not found.');
  const { id, doStatus, courierStatus, courier, trackingNo, courierOrderRef } = row;
  if (doStatus === DoStatus.CANCELLED || courierStatus === CourierStatus.CANCELLED) return noLabel('This parcel is cancelled, so it has no label.');
  if (courier !== null && trackingNo !== null) return (printAnyway ? null : mayStillBeCancelled(row, courier)) ?? { doId: id, trackingNo, courier };
  if (courierOrderRef !== null) return noLabel('The courier has not confirmed this order yet. Please try again in a few minutes.');
  return noLabel('This parcel has no tracking number yet. Book it with the courier first.');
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

const systemFailureIn = (failures: Labels['failures']) => failures.find(({ failure }) => failure.kind === CourierErrorKind.SYSTEM)?.failure.message ?? null;

async function ringIt(erp: ErpClient, companyId: number, failed: Map<ShownCourier, string>): Promise<void> {
  const today = malaysiaDate(new Date());
  const rings = [...failed].map(([courier, reason]) => {
    const name = COURIER_NAMES[courier];
    return erp.alertCreateFailed({
      title: `${name} labels cannot be printed`,
      body: `Staff cannot print ${name} labels. ${reason}`,
      dedupeKey: `LABELS_FAILED:${String(companyId)}:${courier}:${today}`,
    });
  });
  await Promise.all(rings);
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
  return { files, refused, courier: shownCourier(courier.code), systemFailure: systemFailureIn(failures) };
}

async function labelsOf(couriers: CompanyCouriers, code: CourierCode, parcels: BookedDo[]) {
  const courier = couriers.withCode(code);
  if (courier === null) return [{ files: [], refused: parcels.map(({ doId }) => ({ doId, reason: NOT_AVAILABLE })), courier: shownCourier(code), systemFailure: null }];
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
  const checked = reading.doIds.map((doId) => ({ doId, parcel: bookedDo(rows.get(doId), reading.printAnyway) }));
  const byCourier = Map.groupBy(
    checked.flatMap(({ parcel }) => ('reason' in parcel ? [] : [parcel])),
    ({ courier }) => courier,
  );
  const answers = (await Promise.all([...byCourier].map(([code, parcels]) => labelsOf(couriers, code, parcels)))).flat();
  const failed = new Map(answers.flatMap(({ courier, systemFailure }) => (systemFailure === null ? [] : [[courier, systemFailure]])));
  const erp = erpClientFrom(c.env, { companyId, actingUser: String(c.get('user').uid) }, new ErpCalls());
  if (erp !== null) await ringIt(erp, companyId, failed);
  const reasons = new Map(answers.flatMap(({ refused }) => refused.map(({ doId, reason }) => [doId, reason])));
  return c.json({
    files: answers.flatMap(({ files }) => files),
    notPrinted: checked.flatMap(({ doId, parcel }) => {
      const refusal = 'reason' in parcel ? parcel : noLabelFrom(reasons.get(doId));
      return refusal === null ? [] : [{ doId, doNumber: rows.get(doId)?.doNumber ?? null, message: refusal.reason, canPrintAnyway: refusal.canPrintAnyway }];
    }),
  });
});
