import { eq, sql } from 'drizzle-orm';
import type { CompanySettings } from '../routes/settings-body';
import type { CompanyDatabase } from './client';
import { settings } from './schema';

/** A company's own settings. `updatedAt` is null while nobody has saved any. */
export interface SavedCompanySettings extends CompanySettings {
  updatedAt: Date | null;
}

const DEFAULTS: SavedCompanySettings = { statusCheckMinutes: 60, bookingRetryMinutes: 60, updatedAt: null };

const SAVED = { statusCheckMinutes: settings.statusCheckMinutes, bookingRetryMinutes: settings.bookingRetryMinutes, updatedAt: settings.updatedAt, updatedBy: settings.updatedBy };

const TIMER_IS_LATE_MINUTES = 5;

const asSaved = ({ updatedBy, updatedAt, ...chosen }: CompanySettings & { updatedBy: number | null; updatedAt: Date }): SavedCompanySettings => ({ ...chosen, updatedAt: updatedBy === null ? null : updatedAt });

/** The company's settings, or the agreed defaults while it has none (D19). */
export async function findCompanySettings(db: CompanyDatabase, companyId: number): Promise<SavedCompanySettings> {
  const [saved] = await db.select(SAVED).from(settings).where(eq(settings.companyId, companyId)).prepare('company_settings').execute();
  return saved === undefined ? DEFAULTS : asSaved(saved);
}

/** Saves the company's settings over whatever was there. The last save wins. */
export async function saveCompanySettings(
  db: CompanyDatabase,
  { companyId, change, savedBy }: { companyId: number; change: CompanySettings; savedBy: number },
): Promise<SavedCompanySettings> {
  const columns = { ...change, updatedBy: savedBy, updatedAt: sql`now()` };
  const [saved] = await db
    .insert(settings)
    .values({ companyId, ...columns })
    .onConflictDoUpdate({ target: settings.companyId, set: columns })
    .returning(SAVED)
    .prepare('save_company_settings')
    .execute();
  if (saved === undefined) throw new Error('The company settings were not saved.');
  return asSaved(saved);
}

/**
 * Takes the company's status check when it is time for one (D19). False when the last one is too recent, or when another run has just taken it.
 * The timer never comes at the exact second, so a check counts as due a few minutes early. Otherwise an hour would become an hour and a quarter.
 */
export async function takeStatusCheck(db: CompanyDatabase, companyId: number): Promise<boolean> {
  const isDue = sql`${settings.lastStatusCheckAt} IS NULL OR ${settings.lastStatusCheckAt} <= now() - make_interval(mins => ${settings.statusCheckMinutes} - ${TIMER_IS_LATE_MINUTES})`;
  const taken = await db
    .insert(settings)
    .values({ companyId, lastStatusCheckAt: sql`now()` })
    .onConflictDoUpdate({ target: settings.companyId, set: { lastStatusCheckAt: sql`now()` }, setWhere: isDue })
    .returning({ companyId: settings.companyId })
    .prepare('take_status_check')
    .execute();
  return taken.length > 0;
}
