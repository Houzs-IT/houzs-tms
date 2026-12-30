import { and, eq, sql, type SQL } from 'drizzle-orm';
import { FindBy } from '../courier/courier';
import type { FakeOrder, FakeOrderStore, FakeStatusEntry } from '../courier/fake/store';
import type { InCompany } from './client';
import { isFakeCourierDown } from './fake-courier-outages';
import { fakeCourierOrders } from './schema';

const storedEntry = ({ statusCode, occurredAt }: FakeStatusEntry) => ({ statusCode, occurredAt: occurredAt.toISOString() });

const withEntry = (entry: FakeStatusEntry) => sql`${fakeCourierOrders.history} || ${JSON.stringify([storedEntry(entry)])}::jsonb`;

/** The fake courier's orders in Postgres, one company's only (D24). */
export class PostgresFakeOrderStore implements FakeOrderStore {
  readonly #inCompany: InCompany;
  readonly #companyId: number;

  constructor(inCompany: InCompany, companyId: number) {
    this.#inCompany = inCompany;
    this.#companyId = companyId;
  }

  isDown(): Promise<boolean> {
    return this.#inCompany((db) => isFakeCourierDown(db, this.#companyId));
  }

  add(order: FakeOrder): Promise<boolean> {
    return this.#inCompany(async (db) => {
      const added = await db
        .insert(fakeCourierOrders)
        .values({ ...order, companyId: this.#companyId, history: order.history.map(storedEntry) })
        .onConflictDoNothing({ target: [fakeCourierOrders.companyId, fakeCourierOrders.orderRef] })
        .returning({ orderRef: fakeCourierOrders.orderRef })
        .prepare('add_fake_order')
        .execute();
      return added.length > 0;
    });
  }

  find(by: FindBy, id: string): Promise<FakeOrder | null> {
    const column = by === FindBy.ORDER_REF ? fakeCourierOrders.orderRef : fakeCourierOrders.trackingNo;
    return this.#inCompany(async (db) => {
      const [found] = await db
        .select()
        .from(fakeCourierOrders)
        .where(and(eq(fakeCourierOrders.companyId, this.#companyId), eq(column, id)))
        .prepare(`find_fake_order_by_${by}`)
        .execute();
      if (found === undefined) return null;
      const { orderRef, trackingNo, recipientPostcode, weightG, billedWeightG, pickupDate, history } = found;
      const entries = history.map(({ statusCode, occurredAt }) => ({ statusCode, occurredAt: new Date(occurredAt) }));
      return { orderRef, trackingNo, recipientPostcode, weightG, billedWeightG, pickupDate, history: entries };
    });
  }

  async addStatus(trackingNo: string, entry: FakeStatusEntry): Promise<void> {
    await this.#addWhere(trackingNo, entry, undefined, 'add_fake_status');
  }

  addStatusIfUnchanged(trackingNo: string, entry: FakeStatusEntry, seenStatuses: number): Promise<boolean> {
    const isUnchanged = sql`jsonb_array_length(${fakeCourierOrders.history}) = ${seenStatuses}`;
    return this.#addWhere(trackingNo, entry, isUnchanged, 'add_fake_status_if_unchanged');
  }

  #addWhere(trackingNo: string, entry: FakeStatusEntry, condition: SQL | undefined, queryName: string): Promise<boolean> {
    return this.#inCompany(async (db) => {
      const changed = await db
        .update(fakeCourierOrders)
        .set({ history: withEntry(entry) })
        .where(and(eq(fakeCourierOrders.companyId, this.#companyId), eq(fakeCourierOrders.trackingNo, trackingNo), condition))
        .returning({ trackingNo: fakeCourierOrders.trackingNo })
        .prepare(queryName)
        .execute();
      return changed.length > 0;
    });
  }
}
