import { Hono } from 'hono';

export const app = new Hono();

app.get('/api/tms/health', (c) => c.json({ ok: true }));

export default app;
