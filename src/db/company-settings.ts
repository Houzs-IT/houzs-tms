import { eq, sql } from 'drizzle-orm';
import type { CompanySettings } from '../routes/settings-body';
import type { CompanyDatabase } from './client';
import { settings } from './schema';

/** A company's own settings. `updatedAt` is null while nobody has saved any. */
export interface SavedCompanySettings extends CompanySettings {
  updatedAt: Date | null;
}

const DEFAULTS: SavedCompanySettings = { bookingRetryMinutes: 60, updatedAt: null };

const SAVED = { bookingRetryMinutes: settings.bookingRetryMinutes, updatedAt: settings.updatedAt };

/** The company's settings, or the agreed defaults while it has none (D19). */
export async function findCompanySettings(db: CompanyDatabase, companyId: number): Promise<SavedCompanySettings> {
  const [saved] = await db.select(SAVED).from(settings).where(eq(settings.companyId, companyId)).prepare('company_settings').execute();
  return saved ?? DEFAULTS;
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
  return saved;
}
