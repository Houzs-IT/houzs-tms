import { callerPath, withEgressCaller } from '@houzs-it/egress-tracking';
import { Hono } from 'hono';
import { BACKGROUND_PATH, doInBackground, handleMessages, type BackgroundBindings } from './background/hand-over';
import { WorkKind } from './background/work';
import type { BookingMessage } from './booking/jobs';
import { flushAfterRequest, flushQuietly, watchErrors } from './health/error-counts';
import { reportHealth, type HealthBindings } from './health/hub';
import { backgroundRoutes } from './routes/background';
import { bookingRoutes } from './routes/booking';
import { answerFailure } from './routes/errors';
import { healthRoutes } from './routes/health';
import { labelRoutes } from './routes/labels';
import { packingRoutes } from './routes/packing';
import { parcelRoutes } from './routes/parcels';
import { settingsRoutes } from './routes/settings';
import { testParcelRoutes } from './routes/test-parcels';
import { webhookRoutes } from './routes/webhooks';
import { isDeployedMessage, isStatusBatch, type DeployedMessage, type StatusMessage } from './statuses/queue';

watchErrors();

export const app = new Hono();

app.use((c, next) => withEgressCaller(callerPath(c.req.method, new URL(c.req.url).pathname), next));
app.use(async (c, next) => {
  try {
    await next();
  } finally {
    flushAfterRequest(c);
  }
});

app.get('/api/tms/health', (c) => c.json({ ok: true }));
app.route('/health', healthRoutes);
app.route('/api/tms', bookingRoutes);
app.route('/api/tms/parcels', parcelRoutes);
app.route('/api/tms/parcels/labels', labelRoutes);
app.route('/api/tms/parcels', packingRoutes);
app.route('/api/tms/settings', settingsRoutes);
app.route('/api/tms/webhooks', webhookRoutes);
app.route('/api/tms/test', testParcelRoutes);
app.route(BACKGROUND_PATH, backgroundRoutes);

app.onError(answerFailure);

export { ErpInternalEntrypoint } from './routes/erp-internal';

/** Everything the Worker's handlers use: the background work's connections and the health report's. */
export interface TmsBindings extends BackgroundBindings, HealthBindings {}

export default {
  fetch: app.fetch,
  queue: async (batch, bindings) => {
    try {
      await (isStatusBatch(batch)
        ? handleMessages(batch, bindings, ({ body: message }) => (isDeployedMessage(message) ? { kind: WorkKind.TIMED_CHECK } : { kind: WorkKind.STATUS, message }))
        : handleMessages(batch as MessageBatch<BookingMessage>, bindings, ({ body: message, attempts: delivery }) => ({ kind: WorkKind.BOOKING, message, delivery })));
    } finally {
      await flushQuietly(bindings);
    }
  },
  scheduled: async (_controller, bindings) => {
    try {
      await doInBackground(bindings, { kind: WorkKind.TIMED_CHECK });
    } finally {
      await reportHealth(bindings);
    }
  },
} satisfies ExportedHandler<TmsBindings, BookingMessage | StatusMessage | DeployedMessage>;
