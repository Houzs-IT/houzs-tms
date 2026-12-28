import { hasCollected } from '../booking/has-collected';
import type { CompanyDatabase } from '../db/client';
import { findWaitingParcels } from '../db/packing';
import type { ParcelRow } from '../db/parcels';
import { findStatusEvents } from '../db/status-events';

/** The waiting parcels that the courier has never collected, by all their statuses, as a scan decides it too (D5). `warehouseId` is null for every warehouse. */
export async function uncollectedParcels(db: CompanyDatabase, companyId: number, warehouseId: string | null): Promise<ParcelRow[]> {
  const waiting = await findWaitingParcels(db, companyId, warehouseId);
  if (waiting.length === 0) return [];
  const events = await findStatusEvents(
    db,
    companyId,
    waiting.map(({ id }) => id),
  );
  const eventsOf = Map.groupBy(events, ({ deliveryOrderId }) => deliveryOrderId);
  return waiting.filter((row) => !hasCollected(row, eventsOf.get(row.id) ?? []));
}
