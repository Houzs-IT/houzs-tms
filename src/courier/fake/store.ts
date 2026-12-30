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
  pickupDate: string | null;
  history: FakeStatusEntry[];
}

/**
 * Where the fake courier keeps its orders, and whether a tester made it give no answer now (D24).
 *
 * `add` answers false, and stores nothing, when the order ref is already used.
 * `addStatus` always adds. `addStatusIfUnchanged` checks and adds in one step: it answers false, and stores nothing, when the history no longer has `seenStatuses` entries.
 */
export interface FakeOrderStore {
  isDown(): Promise<boolean>;
  add(order: FakeOrder): Promise<boolean>;
  find(by: FindBy, id: string): Promise<FakeOrder | null>;
  addStatus(trackingNo: string, entry: FakeStatusEntry): Promise<void>;
  addStatusIfUnchanged(trackingNo: string, entry: FakeStatusEntry, seenStatuses: number): Promise<boolean>;
}
