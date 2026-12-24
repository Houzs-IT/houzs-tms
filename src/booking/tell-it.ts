import { COURIER_NAMES, shownCourier } from '../courier/company-couriers';
import type { CourierCode } from '../courier/courier';
import type { InCompany } from '../db/client';
import { findLastGoodAttempt, saveItTold } from '../db/courier-orders';
import type { ErpClient } from '../erp/client';

/** Rings IT once per outage: the ERP rings each key once, and the key changes when a create works again (D24). It never throws. */
export async function tellIt(
  { erp, inCompany, companyId }: { erp: ErpClient; inCompany: InCompany; companyId: number },
  { courier, reason, attemptIds }: { courier: CourierCode; reason: string; attemptIds: string[] },
): Promise<void> {
  try {
    const name = COURIER_NAMES[shownCourier(courier)];
    const lastGood = await inCompany((db) => findLastGoodAttempt(db, companyId, courier));
    const isTold = await erp.alertCreateFailed({
      title: `${name} orders cannot be created`,
      body: `Staff cannot create ${name} orders. ${reason}`,
      dedupeKey: `CREATE_FAILED:${String(companyId)}:${shownCourier(courier)}:${lastGood ?? 'none'}`,
    });
    if (isTold && attemptIds.length > 0) await inCompany((db) => saveItTold(db, companyId, attemptIds));
  } catch (error) {
    console.error({ event: 'tell-it-failed', reason: error instanceof Error ? error.message : String(error) });
  }
}
