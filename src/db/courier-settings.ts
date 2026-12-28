import { and, eq, sql } from 'drizzle-orm';
import type { WarehouseSettings } from '../routes/settings-body';
import type { CompanyDatabase } from './client';
import { courierSettings } from './schema';

export type CourierSettingsRow = typeof courierSettings.$inferSelect;

export function findCourierSettings(db: CompanyDatabase, companyId: number): Promise<CourierSettingsRow[]> {
  return db.select().from(courierSettings).where(eq(courierSettings.companyId, companyId)).prepare('courier_settings').execute();
}

/** The settings of one warehouse, or null when nobody filled them in. */
export async function findWarehouseSettings(db: CompanyDatabase, companyId: number, warehouseId: string): Promise<CourierSettingsRow | null> {
  const [row] = await db
    .select()
    .from(courierSettings)
    .where(and(eq(courierSettings.companyId, companyId), eq(courierSettings.warehouseId, warehouseId)))
    .prepare('warehouse_settings')
    .execute();
  return row ?? null;
}

/** Saves one warehouse's settings over whatever was there. The last save wins. */
export async function saveCourierSettings(
  db: CompanyDatabase,
  { companyId, warehouseId, settings, savedBy }: { companyId: number; warehouseId: string; settings: WarehouseSettings; savedBy: number },
): Promise<CourierSettingsRow> {
  const { sender, deliveryMan } = settings;
  const details = {
    senderName: sender.name,
    senderPhone: sender.phone,
    senderAddress: sender.address,
    senderPostcode: sender.postcode,
    deliveryManName: deliveryMan?.name ?? null,
    deliveryManPhone: deliveryMan?.phone ?? null,
    updatedBy: savedBy,
    updatedAt: sql`now()`,
  };
  const [saved] = await db
    .insert(courierSettings)
    .values({ companyId, warehouseId, ...details })
    .onConflictDoUpdate({ target: [courierSettings.companyId, courierSettings.warehouseId], set: details })
    .returning()
    .prepare('save_courier_settings')
    .execute();
  if (saved === undefined) throw new Error('The courier settings were not saved.');
  return saved;
}
