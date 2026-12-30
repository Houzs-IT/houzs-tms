import { waitUntil } from 'cloudflare:workers';
import { Hono } from 'hono';
import { CourierNeed } from '../auth/access';
import { requireCourierAccess } from '../auth/middleware';
import type { BookingBindings } from '../booking/context';
import type { Company } from '../booking/companies';
import { parsedJson } from '../courier/json';
import { companyDatabase, inCompany } from '../db/client';
import { endFakeOutage, startFakeOutage } from '../db/fake-courier-outages';
import { workingLink } from '../db/tracking-links';
import { isUuid } from '../erp/client';
import { wholeSoNumber } from '../erp/so-number';
import { TEST_STATUS_NAMES, moveTestParcel, testStatusIn } from '../statuses/move-test-parcel';
import { queueStatus, type StatusQueueBindings } from '../statuses/queue';
import type { ConnectedEnv } from './connections';
import { ApiErrorCode, NOT_AVAILABLE, NO_LINKS_FOR_COMPANY } from './errors';

interface TestParcelEnv extends ConnectedEnv {
  Bindings: ConnectedEnv['Bindings'] & BookingBindings & StatusQueueBindings & { COMPANIES: Company[] };
}

/** Testers move a parcel to any status, make the courier give no answer, and get an SO's tracking code (D10, D21, D24). There is no such endpoint where no courier is simulated, so never in production. */
export const testParcelRoutes = new Hono<TestParcelEnv>();

testParcelRoutes.use(async (c, next) => {
  if (c.env.SIMULATED_COURIERS.length === 0) return c.json({ error: ApiErrorCode.NOT_FOUND, message: 'There is no such endpoint.' }, 404);
  await next();
});

testParcelRoutes.post('/parcels/status', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const body = parsedJson(await c.req.text());
  const { doId, status: picked } = (typeof body === 'object' && body !== null ? body : {}) as { doId?: unknown; status?: unknown };
  const status = testStatusIn(typeof picked === 'string' ? picked.toUpperCase() : null);
  if (typeof doId !== 'string' || !isUuid(doId)) return c.json({ error: ApiErrorCode.INVALID_BODY, message: 'doId must be the id of a delivery order.' }, 400);
  if (status === null) return c.json({ error: ApiErrorCode.INVALID_BODY, message: `status must be one of ${TEST_STATUS_NAMES}.` }, 400);
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: NOT_AVAILABLE }, 503);
  const companyId = c.get('companyId');
  const pushId = await moveTestParcel(companyDatabase(database.connectionString, companyId), companyId, { doId, status });
  if (pushId === null) return c.json({ error: ApiErrorCode.PARCEL_NOT_FOUND, message: 'This delivery order has no test parcel.' }, 404);
  const companyCode = c.get('user').companies.find(({ id }) => id === companyId)?.code ?? '';
  waitUntil(queueStatus(c.env, { companyId, companyCode, pushId }));
  return c.json({ doId, status }, 202);
});

testParcelRoutes.post('/courier/outage', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const body = parsedJson(await c.req.text());
  const { isDown } = (typeof body === 'object' && body !== null ? body : {}) as { isDown?: unknown };
  if (typeof isDown !== 'boolean') return c.json({ error: ApiErrorCode.INVALID_BODY, message: 'isDown must be true or false.' }, 400);
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: NOT_AVAILABLE }, 503);
  const companyId = c.get('companyId');
  const until = await inCompany(database.connectionString, companyId, (db) => (isDown ? startFakeOutage(db, companyId) : endFakeOutage(db, companyId).then(() => null)));
  return c.json({ isDown, until });
});

testParcelRoutes.post('/tracking-links', requireCourierAccess(CourierNeed.MANAGE), async (c) => {
  const body = parsedJson(await c.req.text());
  const { soNumber: given } = (typeof body === 'object' && body !== null ? body : {}) as { soNumber?: unknown };
  const soNumber = typeof given === 'string' ? wholeSoNumber(given) : null;
  if (soNumber === null) return c.json({ error: ApiErrorCode.INVALID_BODY, message: 'soNumber must be a whole SO number.' }, 400);
  const companyId = c.get('companyId');
  if (!c.env.COMPANIES.some(({ id }) => id === companyId)) return c.json({ error: ApiErrorCode.INVALID_QUERY, message: NO_LINKS_FOR_COMPANY }, 400);
  const database = c.env.HYPERDRIVE;
  if (database === undefined) return c.json({ error: ApiErrorCode.DATABASE_NOT_CONFIGURED, message: NOT_AVAILABLE }, 503);
  const { code } = await inCompany(database.connectionString, companyId, (db) => workingLink(db, companyId, soNumber));
  return c.json({ soNumber, code });
});
