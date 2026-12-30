import { and, asc, countDistinct, desc, eq, getTableColumns, ilike, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { CourierStatus, ProblemStatus } from '../courier/courier';
import { codesOfProblem } from '../courier/status-label';
import { NOT_BOOKED, PICKUP_LATE, type ParcelQuery, type StatusFilter } from '../routes/parcel-query';
import type { CompanyDatabase } from './client';
import { isPickupLate } from './late-pickups';
import { DeliveryType, DoStatus, deliveryOrders } from './schema';

export const SALES_ORDERS_PER_PAGE = 50;

const containing = (search: string) => `%${search.replace(/[\\%_]/g, '\\$&')}%`;

/** A postage DO with its place among the SO's parcels. A cancelled DO has no place and is not counted. */
export type ParcelRow = typeof deliveryOrders.$inferSelect & { groupNumber: string; parcelNo: number | null; parcelCount: number };

/** Every postage DO of the company, to select from. */
export function companyParcels(db: CompanyDatabase, companyId: number) {
  const groupNumber = sql<string>`coalesce(${deliveryOrders.soNumber}, ${deliveryOrders.doNumber})`;
  const isCancelled = sql`(${deliveryOrders.doStatus} = ${DoStatus.CANCELLED})`;
  return db
    .select({
      ...getTableColumns(deliveryOrders),
      groupNumber: groupNumber.as('group_number'),
      parcelNo: sql<number | null>`CASE WHEN ${isCancelled} THEN NULL ELSE row_number() OVER (PARTITION BY ${groupNumber}, ${isCancelled} ORDER BY ${deliveryOrders.doNumber})::int END`.as('parcel_no'),
      parcelCount: sql<number>`count(*) FILTER (WHERE NOT ${isCancelled}) OVER (PARTITION BY ${groupNumber})::int`.as('parcel_count'),
    })
    .from(deliveryOrders)
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.deliveryType, DeliveryType.POSTAGE)))
    .as('parcels');
}

type CompanyParcels = ReturnType<typeof companyParcels>;

const PROBLEMS: ReadonlySet<StatusFilter> = new Set(Object.values(ProblemStatus));
const isProblem = (filter: StatusFilter): filter is ProblemStatus => PROBLEMS.has(filter);

function hasStatus(db: CompanyDatabase, parcels: CompanyParcels, filter: StatusFilter): SQL | undefined {
  if (filter === NOT_BOOKED) return and(isNull(parcels.courierStatus), ne(parcels.doStatus, DoStatus.CANCELLED));
  if (filter === PICKUP_LATE) return isPickupLate(db, parcels);
  if (isProblem(filter)) {
    const codes = codesOfProblem(filter).map(({ courier, statusCodes }) => and(eq(parcels.courier, courier), inArray(parcels.courierStatusCode, statusCodes)));
    return and(eq(parcels.courierStatus, CourierStatus.PROBLEM), or(...codes));
  }
  if (filter === CourierStatus.CANCELLED) {
    return or(eq(parcels.courierStatus, filter), and(isNull(parcels.courierStatus), eq(parcels.doStatus, DoStatus.CANCELLED)));
  }
  return eq(parcels.courierStatus, filter);
}

function filterFor(db: CompanyDatabase, parcels: CompanyParcels, { search, statuses }: ParcelQuery, searchedSoDoIds: string[]): SQL | undefined {
  const pattern = containing(search);
  return and(
    search === ''
      ? undefined
      : or(
          ilike(parcels.soNumber, pattern),
          ilike(parcels.doNumber, pattern),
          ilike(parcels.trackingNo, pattern),
          ilike(parcels.customerName, pattern),
          searchedSoDoIds.length === 0 ? undefined : inArray(parcels.id, searchedSoDoIds),
        ),
    or(...statuses.map((status) => hasStatus(db, parcels, status))),
  );
}

/**
 * One page of a company's parcels: 50 SOs, newest SO number first, each SO's parcels in DO number order.
 * `searchedSoDoIds` are the DOs of the SO typed in the search box; the search finds them too.
 */
export async function findParcels(db: CompanyDatabase, companyId: number, query: ParcelQuery, searchedSoDoIds: string[]): Promise<{ rows: ParcelRow[]; totalSalesOrders: number }> {
  const parcels = companyParcels(db, companyId);
  const filter = filterFor(db, parcels, query, searchedSoDoIds);
  const [total] = await db.select({ salesOrders: countDistinct(parcels.groupNumber) }).from(parcels).where(filter).prepare('count_sales_orders').execute();
  const page = db
    .select({ groupNumber: parcels.groupNumber })
    .from(parcels)
    .where(filter)
    .groupBy(parcels.groupNumber)
    .orderBy(desc(parcels.groupNumber))
    .limit(SALES_ORDERS_PER_PAGE)
    .offset((query.page - 1) * SALES_ORDERS_PER_PAGE);
  const rows = await db
    .select()
    .from(parcels)
    .where(and(filter, inArray(parcels.groupNumber, page)))
    .orderBy(desc(parcels.groupNumber), asc(parcels.doNumber))
    .prepare('parcels_page')
    .execute();
  return { rows, totalSalesOrders: total?.salesOrders ?? 0 };
}
