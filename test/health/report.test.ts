import { describe, expect, it } from 'vitest';
import { buildReport, CheckStatus, type HealthCheck } from '../../src/health/report';

const TIME = new Date('2027-01-03T01:00:00Z');
const DB = { ok: true, latency_ms: 12 };
const OK_CHECK: HealthCheck = { key: 'spx', label: 'SPX courier', value: '0 open problems', status: CheckStatus.OK, summary: 'Answering, no open parcel problems.' };

describe('the health report for the IT Hub', () => {
  it('stays ok with warnings, and lists each one as a problem', () => {
    const warning: HealthCheck = { key: 'queues', label: 'Booking queue', value: '1 lost, 2 waiting', status: CheckStatus.WARNING, summary: '1 booking jobs were lost by the queue; the timer starts them again.' };
    expect(buildReport({ time: TIME, db: DB, counts: { lost_jobs: 1 }, checks: [OK_CHECK, warning] })).toEqual({
      ok: true,
      time: '2027-01-03T01:00:00.000Z',
      db: DB,
      counts: { lost_jobs: 1 },
      checks: [OK_CHECK, warning],
      problems: ['Booking queue: 1 booking jobs were lost by the queue; the timer starts them again.'],
    });
  });

  it('is not ok when a check is critical', () => {
    const critical: HealthCheck = { key: 'database', label: 'Database', value: 'not connected', status: CheckStatus.CRITICAL, summary: 'Production database not wired up yet' };
    const report = buildReport({ time: TIME, db: { ok: false, latency_ms: null }, counts: {}, checks: [critical] });
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual(['Database: Production database not wired up yet']);
  });

  it('is not ok when the database is down, even with no critical check', () => {
    expect(buildReport({ time: TIME, db: { ok: false, latency_ms: null }, counts: {}, checks: [OK_CHECK] }).ok).toBe(false);
  });

  it('does not list an off check as a problem', () => {
    const off: HealthCheck = { key: 'whatsapp', label: 'WhatsApp sends', value: 'not read', status: CheckStatus.OFF, summary: 'No database to read from.' };
    expect(buildReport({ time: TIME, db: DB, counts: {}, checks: [off] }).problems).toEqual([]);
  });
});
