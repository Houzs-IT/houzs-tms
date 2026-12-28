import { waitUntil } from 'cloudflare:workers';
import { Hono } from 'hono';
import type { BookingBindings } from '../booking/context';
import { companyOfDo, type Company } from '../booking/companies';
import { readCourierPush } from '../courier/company-couriers';
import { CourierCode, PushOutcome } from '../courier/courier';
import { parsedJson } from '../courier/json';
import { inCompany } from '../db/client';
import { saveCourierPush } from '../db/courier-pushes';
import { queueStatus, type StatusQueueBindings } from '../statuses/queue';
import { ApiErrorCode } from './errors';

interface WebhookEnv {
  Bindings: BookingBindings & StatusQueueBindings & { COMPANIES: Company[] };
}

/** SPX sends a parcel's new status to `/spx`. It wants its 200 within 3 seconds, so the message is only saved and queued (D24). A signed message we cannot use gets its 200 too, because SPX stops sending after repeated refusals. */
export const webhookRoutes = new Hono<WebhookEnv>();

webhookRoutes.post('/spx', async (c) => {
  const body = await c.req.text();
  const reading = await readCourierPush(c.env, { headers: c.req.raw.headers, body });
  const database = c.env.HYPERDRIVE;
  if (reading === null || database === undefined) return c.json({ error: ApiErrorCode.COURIER_NOT_AVAILABLE, message: 'Not set up yet.' }, 503);
  if (reading.outcome === PushOutcome.BAD_SIGNATURE) return c.json({ error: ApiErrorCode.BAD_SIGNATURE, message: 'The signature is not valid.' }, 401);
  if (reading.outcome !== PushOutcome.ACCEPTED) {
    console.error({ event: 'push-unreadable', courier: CourierCode.SPX });
    return c.json({ ok: true });
  }
  const { push } = reading;
  const company = companyOfDo(c.env.COMPANIES, push.orderRef);
  if (company === null) {
    console.error({ event: 'push-of-no-company', courier: CourierCode.SPX, orderRef: push.orderRef });
    return c.json({ ok: true });
  }
  const pushId = await inCompany(database.connectionString, company.id, (db) => saveCourierPush(db, company.id, { courier: CourierCode.SPX, push, raw: parsedJson(body) }));
  waitUntil(queueStatus(c.env, { companyId: company.id, companyCode: company.code, pushId }));
  return c.json({ ok: true });
});
