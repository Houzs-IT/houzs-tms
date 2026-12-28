import { CourierCode, PushOutcome } from '../courier/courier';
import { FakeCourier } from '../courier/fake/fake-courier';
import { FakeStatusCode } from '../courier/fake/statuses';
import { parsedJson } from '../courier/json';
import type { InCompany } from '../db/client';
import { saveCourierPush } from '../db/courier-pushes';
import { PostgresFakeOrderStore } from '../db/fake-courier-store';
import { findParcelsWithSteps } from '../db/parcel-steps';

const TEST_STATUSES = new Map<unknown, FakeStatusCode>(Object.values(FakeStatusCode).map((code) => [code, code]));

/** The status a tester picked, or null when there is no such status. */
export const testStatusIn = (value: unknown): FakeStatusCode | null => TEST_STATUSES.get(value) ?? null;

/** The words for the statuses a tester can pick. */
export const TEST_STATUS_NAMES = [...TEST_STATUSES.values()].join(', ');

/** Gives a simulated parcel this status now, and saves the courier's message about it like the webhook does (D24). Gives the message's id, or null when the DO has no simulated parcel. */
export async function moveTestParcel(inCompany: InCompany, companyId: number, { doId, status }: { doId: string; status: FakeStatusCode }): Promise<string | null> {
  const [parcel] = await inCompany((db) => findParcelsWithSteps(db, companyId, [doId]));
  if (parcel === undefined || parcel.trackingNo === null || parcel.courier !== CourierCode.FAKE) return null;
  const courier = new FakeCourier({ store: new PostgresFakeOrderStore(inCompany, companyId), now: () => new Date(), pushSecret: crypto.randomUUID() });
  const message = await courier.moveParcel(parcel.trackingNo, status);
  if (message === null) return null;
  const reading = await courier.readStatusPush(message);
  if (reading.outcome !== PushOutcome.ACCEPTED) throw new Error(`the simulated message was not accepted: ${reading.outcome}`);
  return inCompany((db) => saveCourierPush(db, companyId, { courier: CourierCode.FAKE, push: reading.push, raw: parsedJson(message.body) }));
}
