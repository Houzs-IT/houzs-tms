import { FindBy } from '../../src/courier/courier';
import type { FakeOrder, FakeOrderStore, FakeStatusEntry } from '../../src/courier/fake/store';

export class MemoryOrderStore implements FakeOrderStore {
  readonly #orders: FakeOrder[] = [];
  isSwitchedOff = false;

  isDown(): Promise<boolean> {
    return Promise.resolve(this.isSwitchedOff);
  }

  add(order: FakeOrder): Promise<boolean> {
    if (this.#orders.some((stored) => stored.orderRef === order.orderRef)) return Promise.resolve(false);
    this.#orders.push(structuredClone(order));
    return Promise.resolve(true);
  }

  find(by: FindBy, id: string): Promise<FakeOrder | null> {
    const found = this.#orders.find((order) => (by === FindBy.ORDER_REF ? order.orderRef : order.trackingNo) === id);
    return Promise.resolve(found === undefined ? null : structuredClone(found));
  }

  addStatus(trackingNo: string, entry: FakeStatusEntry): Promise<void> {
    this.#orders.find((order) => order.trackingNo === trackingNo)?.history.push(structuredClone(entry));
    return Promise.resolve();
  }

  addStatusIfUnchanged(trackingNo: string, entry: FakeStatusEntry, seenStatuses: number): Promise<boolean> {
    const order = this.#orders.find((stored) => stored.trackingNo === trackingNo);
    if (order?.history.length !== seenStatuses) return Promise.resolve(false);
    order.history.push(structuredClone(entry));
    return Promise.resolve(true);
  }
}
