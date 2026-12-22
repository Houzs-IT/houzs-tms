import type { FindBy } from '../courier';

/** One status the fake courier gave a parcel. */
export interface FakeStatusEntry {
  statusCode: string;
  occurredAt: Date;
}

/** An order at the fake courier. It keeps no name, phone or address, so it never holds customer data. */
export interface FakeOrder {
  orderRef: string;
  trackingNo: string;
  recipientPostcode: string;
  weightG: number;
  billedWeightG: number;
  history: FakeStatusEntry[];
}

/**
 * Where the fake courier keeps its orders (D24).
 *
 * `add` answers false, and stores nothing, when the order ref is already used.
 */
export interface FakeOrderStore {
  add(order: FakeOrder): Promise<boolean>;
  find(by: FindBy, id: string): Promise<FakeOrder | null>;
  addStatus(trackingNo: string, entry: FakeStatusEntry): Promise<void>;
}
