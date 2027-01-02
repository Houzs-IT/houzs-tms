/** How one check stands, as the IT Hub shows it. */
export enum CheckStatus {
  OK = 'ok',
  WARNING = 'warning',
  CRITICAL = 'critical',
  OFF = 'off',
}

/** One line of the health report. */
export interface HealthCheck {
  key: string;
  label: string;
  value: string;
  status: CheckStatus;
  summary: string;
}

/** What the database check measured. `latency_ms` is null while there is nothing to measure. */
export interface DatabaseHealth {
  ok: boolean;
  latency_ms: number | null;
}

/** The report the IT Hub takes on `POST /api/v1/sys/health`. */
export interface HealthReport {
  ok: boolean;
  time: string;
  db: DatabaseHealth;
  counts: Record<string, number>;
  checks: HealthCheck[];
  problems: string[];
}

const NEEDS_ATTENTION: ReadonlySet<CheckStatus> = new Set([CheckStatus.WARNING, CheckStatus.CRITICAL]);

/** Assembles the report: not ok when the database is down or a check is critical, and every warning or critical check is a problem. */
export function buildReport(parts: { time: Date; db: DatabaseHealth; counts: Record<string, number>; checks: HealthCheck[] }): HealthReport {
  const { time, db, counts, checks } = parts;
  const problems = checks.filter(({ status }) => NEEDS_ATTENTION.has(status)).map(({ label, summary }) => `${label}: ${summary}`);
  return {
    ok: db.ok && !checks.some(({ status }) => status === CheckStatus.CRITICAL),
    time: time.toISOString(),
    db,
    counts,
    checks,
    problems,
  };
}
