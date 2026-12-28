import { callerPath, withEgressCaller } from '@houzs-it/egress-tracking';
import { Hono } from 'hono';
import { handleBookingMessages, type BookingMessage } from './booking/jobs';
import { runTimedCheck, type TimedCheckBindings } from './booking/timed-check';
import { bookingRoutes } from './routes/booking';
import { ApiErrorCode, errorForLog } from './routes/errors';
import { labelRoutes } from './routes/labels';
import { parcelRoutes } from './routes/parcels';
import { settingsRoutes } from './routes/settings';
import { webhookRoutes } from './routes/webhooks';
import { handleStatusMessages, isStatusBatch, type StatusMessage } from './statuses/queue';

export const app = new Hono();

app.use((c, next) => withEgressCaller(callerPath(c.req.method, new URL(c.req.url).pathname), next));

app.get('/api/tms/health', (c) => c.json({ ok: true }));
app.route('/api/tms', bookingRoutes);
app.route('/api/tms/parcels', parcelRoutes);
app.route('/api/tms/parcels/labels', labelRoutes);
app.route('/api/tms/settings', settingsRoutes);
app.route('/api/tms/webhooks', webhookRoutes);

app.onError((error, c) => {
  console.error({ event: 'request-failed', method: c.req.method, path: c.req.path, ...errorForLog(error) });
  return c.json({ error: ApiErrorCode.SERVER_ERROR, message: 'Something went wrong. Please try again.' }, 500);
});

export default {
  fetch: app.fetch,
  queue: (batch, bindings) =>
    isStatusBatch(batch)
      ? withEgressCaller('queue status', () => handleStatusMessages(batch, bindings))
      : withEgressCaller('queue booking', () => handleBookingMessages(batch as MessageBatch<BookingMessage>, bindings)),
  scheduled: (_controller, bindings) => withEgressCaller('cron timed-check', () => runTimedCheck(bindings)),
} satisfies ExportedHandler<TimedCheckBindings, BookingMessage | StatusMessage>;
