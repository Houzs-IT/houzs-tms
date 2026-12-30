import { Hono } from 'hono';
import { isFromTms, type BackgroundBindings } from '../background/hand-over';
import { workHere, type BackgroundWork } from '../background/work';
import { ApiErrorCode } from './errors';

/** Does the work that the TMS's own queues and timer hand over. Cloudflare runs only the public entrypoint beside the database, so the signature keeps everyone else out (D22). */
export const backgroundRoutes = new Hono<{ Bindings: BackgroundBindings }>();

backgroundRoutes.post('/', async (c) => {
  const body = await c.req.text();
  if (!(await isFromTms(c.req.raw.headers, body, c.env.SESSION_SIGNING_KEY))) return c.json({ error: ApiErrorCode.BAD_SIGNATURE, message: 'The signature is not valid.' }, 401);
  return c.json({ isFinished: await workHere(c.env, JSON.parse(body) as BackgroundWork) });
});
