import { callerPath, withEgressCaller } from '@houzs-it/egress-tracking';
import { Hono } from 'hono';
import { handleBookingMessages, type BookingMessage } from './booking/jobs';
import { runTimedCheck, type TimedCheckBindings } from './booking/timed-check';
import { bookingRoutes } from './routes/booking';
import { answerFailure } from './routes/errors';
import { labelRoutes } from './routes/labels';
import { packingRoutes } from './routes/packing';
import { parcelRoutes } from './routes/parcels';
import { settingsRoutes } from './routes/settings';
import { testParcelRoutes } from './routes/test-parcels';
import { webhookRoutes } from './routes/webhooks';
import { handleStatusMessages, isStatusBatch, type StatusMessage } from './statuses/queue';

export const app = new Hono();

app.use((c, next) => withEgressCaller(callerPath(c.req.method, new URL(c.req.url).pathname), next));

app.get('/api/tms/health', (c) => c.json({ ok: true }));
app.route('/api/tms', bookingRoutes);
app.route('/api/tms/parcels', parcelRoutes);
app.route('/api/tms/parcels/labels', labelRoutes);
app.route('/api/tms/parcels', packingRoutes);
app.route('/api/tms/settings', settingsRoutes);
app.route('/api/tms/webhooks', webhookRoutes);
app.route('/api/tms/test', testParcelRoutes);

app.onError(answerFailure);

export { ErpInternalEntrypoint } from './routes/erp-internal';

export default {
  fetch: app.fetch,
  queue: (batch, bindings) =>
    isStatusBatch(batch)
      ? withEgressCaller('queue status', () => handleStatusMessages(batch, bindings))
      : withEgressCaller('queue booking', () => handleBookingMessages(batch as MessageBatch<BookingMessage>, bindings)),
  scheduled: (_controller, bindings) => withEgressCaller('cron timed-check', () => runTimedCheck(bindings)),
} satisfies ExportedHandler<TimedCheckBindings, BookingMessage | StatusMessage>;
