import { sql } from 'drizzle-orm';
import type { Company } from '../booking/companies';
import { inCompany, type DatabaseBindings } from '../db/client';
import { findSilentCouriers } from '../db/courier-outages';
import { companyHealthFigures, type CompanyHealthFigures } from '../db/health';
import { errorForLog } from '../routes/errors';
import { buildReport, CheckStatus, type DatabaseHealth, type HealthCheck, type HealthReport } from './report';

/** What the checks read: the database and the companies the TMS works for. */
export interface HealthCheckBindings extends DatabaseBindings {
  COMPANIES: Company[];
}

const SLOW_READ_MS = 2_000;
const DATABASE = { key: 'database', label: 'Database' };
const NO_DATABASE = 'Production database not wired up yet';

const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

/** One live read, timed. Without a database binding the check is critical: that is a real standing problem on production. */
export async function measureDatabase(bindings: HealthCheckBindings): Promise<{ db: DatabaseHealth; check: HealthCheck }> {
  if (bindings.HYPERDRIVE === undefined) {
    return { db: { ok: false, latency_ms: null }, check: { ...DATABASE, value: 'not connected', status: CheckStatus.CRITICAL, summary: NO_DATABASE } };
  }
  const startedAt = Date.now();
  try {
    await inCompany(bindings.HYPERDRIVE.connectionString, bindings.COMPANIES[0]?.id ?? 0, (db) =>
      db
        .select({ one: sql<number>`1` })
        .from(sql`(SELECT 1) AS one`)
        .prepare('health_ping')
        .execute(),
    );
    const latency = Date.now() - startedAt;
    const isSlow = latency >= SLOW_READ_MS;
    return {
      db: { ok: true, latency_ms: latency },
      check: { ...DATABASE, value: `${String(latency)} ms`, status: isSlow ? CheckStatus.WARNING : CheckStatus.OK, summary: isSlow ? 'Reads answer, but slowly.' : 'Reads answer.' },
    };
  } catch (error) {
    console.error({ event: 'health-database-check-failed', ...errorForLog(asError(error)) });
    return { db: { ok: false, latency_ms: null }, check: { ...DATABASE, value: 'no answer', status: CheckStatus.CRITICAL, summary: 'The database did not answer a live read.' } };
  }
}

interface SystemFigures extends CompanyHealthFigures {
  silent: string[];
}

const FIGURE_KEYS = ['openProblems', 'whatsappFailed24h', 'whatsappStopped24h', 'lostJobs', 'waitingJobs', 'parcelsBooked24h', 'statusesProcessed24h'] as const;

async function systemFigures(connectionString: string, companies: Company[]): Promise<SystemFigures> {
  const total: SystemFigures = { openProblems: 0, whatsappFailed24h: 0, whatsappStopped24h: 0, lostJobs: 0, waitingJobs: 0, parcelsBooked24h: 0, statusesProcessed24h: 0, silent: [] };
  for (const { id: companyId, code } of companies) {
    const { figures, silentCouriers } = await inCompany(connectionString, companyId, async (db) => ({
      figures: await companyHealthFigures(db, companyId),
      silentCouriers: await findSilentCouriers(db, companyId),
    }));
    for (const key of FIGURE_KEYS) total[key] += figures[key];
    total.silent.push(...[...silentCouriers].map((courier) => `${courier} (${code})`));
  }
  return total;
}

function spxCheck({ silent, openProblems }: SystemFigures): HealthCheck {
  const base = { key: 'spx', label: 'SPX courier', value: `${String(openProblems)} open problems` };
  if (silent.length > 0) return { ...base, status: CheckStatus.WARNING, summary: `No answer for a day or more from ${silent.join(', ')}.` };
  if (openProblems > 0) return { ...base, status: CheckStatus.OK, summary: `Answering; ${String(openProblems)} parcel problems still wait for their alert.` };
  return { ...base, status: CheckStatus.OK, summary: 'Answering, no open parcel problems.' };
}

function whatsappCheck({ whatsappFailed24h, whatsappStopped24h }: SystemFigures): HealthCheck {
  const base = { key: 'whatsapp', label: 'WhatsApp sends', value: `${String(whatsappFailed24h)} failed in 24 h` };
  if (whatsappStopped24h > 0) return { ...base, status: CheckStatus.WARNING, summary: `${String(whatsappStopped24h)} messages of the last 24 hours ran out of retries.` };
  if (whatsappFailed24h > 0) return { ...base, status: CheckStatus.OK, summary: `${String(whatsappFailed24h)} messages failed in the last 24 hours and are still being retried.` };
  return { ...base, status: CheckStatus.OK, summary: 'No failed sends in the last 24 hours.' };
}

function queuesCheck({ lostJobs, waitingJobs }: SystemFigures): HealthCheck {
  const base = { key: 'queues', label: 'Booking queue', value: `${String(lostJobs)} lost, ${String(waitingJobs)} waiting` };
  if (lostJobs > 0) return { ...base, status: CheckStatus.WARNING, summary: `${String(lostJobs)} booking jobs were lost by the queue; the timer starts them again.` };
  return { ...base, status: CheckStatus.OK, summary: 'No lost booking jobs.' };
}

const offCheck = (key: string, label: string, summary: string): HealthCheck => ({ key, label, value: 'not read', status: CheckStatus.OFF, summary });

const offChecks = (summary: string): HealthCheck[] => [offCheck('spx', 'SPX courier', summary), offCheck('whatsapp', 'WhatsApp sends', summary), offCheck('queues', 'Booking queue', summary)];

function errorsCheck(counts: Record<string, number> | null): HealthCheck {
  const base = { key: 'errors_24h', label: 'Errors (24 h)' };
  if (counts === null) return { ...base, value: 'not counted', status: CheckStatus.OFF, summary: 'No counter store is set up.' };
  const entries = Object.entries(counts).sort(([, left], [, right]) => right - left);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0) return { ...base, value: '0', status: CheckStatus.OK, summary: 'No errors logged in the last 24 hours.' };
  const worst = entries.slice(0, 3).map(([event, count]) => `${event} ${String(count)}`);
  return { ...base, value: String(total), status: CheckStatus.WARNING, summary: `Logged in the last 24 hours: ${worst.join(', ')}.` };
}

/** Reads everything and assembles the report. A figure that cannot be read turns its checks off instead of losing the whole report. */
export async function gatherReport(bindings: HealthCheckBindings, time: Date, errorCounts: Record<string, number> | null): Promise<HealthReport> {
  const { db, check: databaseCheck } = await measureDatabase(bindings);
  const checks: HealthCheck[] = [databaseCheck];
  let counts: Record<string, number> = {};
  if (bindings.HYPERDRIVE !== undefined && db.ok) {
    try {
      const figures = await systemFigures(bindings.HYPERDRIVE.connectionString, bindings.COMPANIES);
      checks.push(spxCheck(figures), whatsappCheck(figures), queuesCheck(figures));
      counts = {
        parcels_booked_24h: figures.parcelsBooked24h,
        statuses_processed_24h: figures.statusesProcessed24h,
        whatsapp_failed_24h: figures.whatsappFailed24h,
        lost_jobs: figures.lostJobs,
      };
    } catch (error) {
      console.error({ event: 'health-figures-failed', ...errorForLog(asError(error)) });
      checks.push(...offChecks('The figures could not be read; the error is in the TMS log.'));
    }
  } else {
    checks.push(...offChecks('No database to read from.'));
  }
  checks.push(errorsCheck(errorCounts));
  return buildReport({ time, db, counts, checks });
}
