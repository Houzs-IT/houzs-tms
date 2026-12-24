import { CompanyCouriers, type CourierBindings } from '../courier/company-couriers';
import { companyDatabase, type DatabaseBindings, type InCompany } from '../db/client';
import { PostgresFakeOrderStore } from '../db/fake-courier-store';
import { erpClientFrom, type ErpBindings, type ErpClient } from '../erp/client';
import { ApiErrorCode } from '../routes/errors';

/** The connections a booking uses. */
export interface BookingBindings extends CourierBindings, DatabaseBindings, ErpBindings {}

/** Who acts when nobody is signed in, as the ERP records it (D12). */
export enum SystemActor {
  CRON = 'system:cron',
}

/** Who books: a person by user id, or the TMS itself. */
export interface Booker {
  companyId: number;
  companyCode: string;
  actor: number | SystemActor;
}

/** Who books, and what a booking needs. */
export interface BookingContext extends Booker {
  inCompany: InCompany;
  erp: ErpClient;
  couriers: CompanyCouriers;
}

/** The context for this booker, or which connection is not set up. */
export function bookingContextFor(bindings: BookingBindings, booker: Booker): BookingContext | { missing: ApiErrorCode } {
  const { companyId, companyCode, actor } = booker;
  if (bindings.HYPERDRIVE === undefined) return { missing: ApiErrorCode.DATABASE_NOT_CONFIGURED };
  const erp = erpClientFrom(bindings, { companyId, actingUser: String(actor) });
  if (erp === null) return { missing: ApiErrorCode.ERP_NOT_CONFIGURED };
  const inCompany = companyDatabase(bindings.HYPERDRIVE.connectionString, companyId);
  const couriers = new CompanyCouriers({ bindings, companyCode, fakeOrders: new PostgresFakeOrderStore(inCompany, companyId) });
  return { ...booker, inCompany, erp, couriers };
}
