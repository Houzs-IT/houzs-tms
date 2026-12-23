import { and, asc, countDistinct, desc, eq, getTableColumns, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { CourierStatus } from '../courier/courier';
import { NOT_BOOKED, type ParcelQuery } from '../routes/parcel-query';
import { DeliveryType, DoStatus, deliveryOrders } from './schema';

export const SALES_ORDERS_PER_PAGE = 50;

const containing = (search: string) => `%${search.replace(/[\\%_]/g, '\\$&')}%`;

/** A postage DO with its place among the SO's parcels. A cancelled DO has no place and is not counted. */
export type ParcelRow = typeof deliveryOrders.$inferSelect & { groupNumber: string; parcelNo: number | null; parcelCount: number };

function companyParcels(db: PostgresJsDatabase, companyId: number) {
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

function filterFor(parcels: CompanyParcels, { search, statuses }: ParcelQuery): SQL | undefined {
  const courierStatuses = statuses.filter((status): status is CourierStatus => status !== NOT_BOOKED);
  const pattern = containing(search);
  return and(
    search === ''
      ? undefined
      : or(ilike(parcels.soNumber, pattern), ilike(parcels.doNumber, pattern), ilike(parcels.trackingNo, pattern), ilike(parcels.customerName, pattern)),
    statuses.length === 0
      ? undefined
      : or(
          courierStatuses.length === 0 ? undefined : inArray(parcels.courierStatus, courierStatuses),
          statuses.includes(NOT_BOOKED) ? isNull(parcels.courierStatus) : undefined,
        ),
  );
}

/** One page of a company's parcels: 50 SOs, newest SO number first, each SO's parcels in DO number order. */
export async function findParcels(db: PostgresJsDatabase, companyId: number, query: ParcelQuery): Promise<{ rows: ParcelRow[]; totalSalesOrders: number }> {
  const parcels = companyParcels(db, companyId);
  const filter = filterFor(parcels, query);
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
