import { callerPath, withEgressCaller } from '@houzs-it/egress-tracking';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { Hono } from 'hono';
import { shownCourier } from '../courier/company-couriers';
import { hmacHex, hmacMatches } from '../courier/hmac';
import { statusLabel, statusTime } from '../courier/status-label';
import { inCompany, type DatabaseBindings } from '../db/client';
import { findParcelsWithSteps, type ParcelWithSteps } from '../db/parcel-steps';
import { isUuid } from '../erp/client';
import { ApiErrorCode, NOT_AVAILABLE, answerFailure } from './errors';

/** What the ERP's own endpoints of the TMS run with. The key stays unset until the ERP has it too. */
export interface ErpInternalBindings extends DatabaseBindings {
  ERP_SERVICE_TOKEN: string | undefined;
}

const MOST_DOS = 20;
const COMPANY_ID = /^[1-9][0-9]{0,14}$/;

async function isKey(authorization: string, key: string): Promise<boolean> {
  const given = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
  return hmacMatches(await hmacHex(given, key), key, key);
}

function parcelJson(parcel: ParcelWithSteps) {
  const { id, courier, trackingNo, courierStatus, courierStatusCode, bookedAt, etaFrom, etaTo, steps } = parcel;
  return {
    doId: id,
    courier: courier === null ? null : shownCourier(courier),
    trackingNo,
    status: courierStatus,
    statusLabel: courierStatus === null ? null : statusLabel(courier, courierStatus, courierStatusCode),
    statusAt: statusTime(parcel),
    bookedAt,
    expectedDelivery: etaFrom === null || etaTo === null ? null : { from: etaFrom, to: etaTo },
    steps: steps.flatMap(({ courier: by, status, statusCode, occurredAt }) => (status === null ? [] : [{ status, statusLabel: statusLabel(by, status, statusCode), at: occurredAt }])),
  };
}

/** What only the ERP's server may ask (D10). The public app does not have these routes. */
export const erpInternalApp = new Hono<{ Bindings: ErpInternalBindings }>();

erpInternalApp.use((c, next) => withEgressCaller(callerPath(c.req.method, new URL(c.req.url).pathname), next));

erpInternalApp.get('/internal/erp/parcel-steps', async (c) => {
  const { ERP_SERVICE_TOKEN: key, HYPERDRIVE: database } = c.env;
  if (key === undefined || key === '' || !(await isKey(c.req.header('Authorization') ?? '', key))) {
    return c.json({ error: ApiErrorCode.BAD_SERVICE_TOKEN, message: 'The service token is missing or wrong.' }, 401);
  }
  const company = c.req.header('X-Company-Id') ?? '';
  if (!COMPANY_ID.test(company)) return c.json({ error: ApiErrorCode.INVALID_QUERY, message: 'X-Company-Id must be a company id.' }, 400);
  const doIds = (c.req.query('ids') ?? '').split(',');
  if (doIds.length > MOST_DOS || !doIds.every(isUuid)) return c.json({ error: ApiErrorCode.INVALID_QUERY, message: `ids must be 1 to ${String(MOST_DOS)} delivery order ids with commas between them.` }, 400);
  if (database === undefined) return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: NOT_AVAILABLE }, 503);
  const companyId = Number(company);
  const parcels = await inCompany(database.connectionString, companyId, (db) => findParcelsWithSteps(db, companyId, doIds));
  return c.json({ parcels: parcels.map(parcelJson) });
});

erpInternalApp.notFound((c) => c.json({ error: ApiErrorCode.NOT_FOUND, message: 'There is no such endpoint.' }, 404));
erpInternalApp.onError(answerFailure);

/** The entrypoint that the ERP's service binding names. Nothing on the internet reaches it (D12). */
export class ErpInternalEntrypoint extends WorkerEntrypoint<ErpInternalBindings> {
  override fetch(request: Request): Promise<Response> {
    return Promise.resolve(erpInternalApp.fetch(request, this.env, this.ctx));
  }
}
