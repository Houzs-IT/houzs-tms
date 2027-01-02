import { Hono } from 'hono';
import { measureDatabase, type HealthCheckBindings } from '../health/checks';

/** The IT Hub's outside probe: whether the database answers a live read, and how fast. */
export const healthRoutes = new Hono<{ Bindings: HealthCheckBindings }>();

healthRoutes.get('/db', async (c) => {
  const { db } = await measureDatabase(c.env);
  return c.json({ ok: db.ok, db_ms: db.latency_ms }, db.ok ? 200 : 503);
});
