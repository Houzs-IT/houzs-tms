import { CourierCode, type Courier, type PushReading, type PushRequest } from './courier';
import { FakeCourier } from './fake/fake-courier';
import type { FakeOrderStore } from './fake/store';
import { spxAccountFrom, type SpxSettings } from './spx/account';
import { readSpxPush } from './spx/push';
import { SpxCourier } from './spx/spx-courier';

/** A courier staff may see. They never see the fake one (D24). */
export type ShownCourier = Exclude<CourierCode, CourierCode.FAKE>;

/** The courier lists of `wrangler.jsonc` (D24). `ACTIVE_COURIERS` holds, per company code, the couriers for new orders. */
export interface CourierBindings extends SpxSettings {
  ACTIVE_COURIERS: Partial<Record<string, string[]>>;
  SIMULATED_COURIERS: string[];
}

/** The name staff see for each courier. */
export const COURIER_NAMES: Record<ShownCourier, string> = { [CourierCode.SPX]: 'SPX' };

/** Every courier staff may see, switched on or not. */
export const SHOWN_COURIERS: ShownCourier[] = [CourierCode.SPX];

// shortcut: the fake stands in for SPX only, store which courier it plays when a second one is simulated
/** The courier staff see for a stored one. */
export const shownCourier = (code: CourierCode): ShownCourier => (code === CourierCode.FAKE ? CourierCode.SPX : code);

/** Reads a message to our webhook before anybody knows whose parcel it is about. Null when the courier's login is not set up. */
export async function readCourierPush(bindings: SpxSettings, request: PushRequest): Promise<PushReading | null> {
  const settings = spxAccountFrom(bindings);
  return 'missing' in settings ? null : readSpxPush(request, settings.account);
}

/** The couriers one company may use. One per request, because SPX's request limit is counted per adapter. */
export class CompanyCouriers {
  readonly active: ShownCourier[];
  readonly #bindings: CourierBindings;
  readonly #fakeOrders: FakeOrderStore;
  readonly #adapters = new Map<CourierCode, Courier>();

  constructor(options: { bindings: CourierBindings; companyCode: string; fakeOrders: FakeOrderStore }) {
    const listed = options.bindings.ACTIVE_COURIERS[options.companyCode] ?? [];
    this.active = SHOWN_COURIERS.filter((code) => listed.includes(code));
    this.#bindings = options.bindings;
    this.#fakeOrders = options.fakeOrders;
  }

  forNewOrders(shown: ShownCourier): Courier | null {
    if (!this.active.includes(shown)) return null;
    return this.withCode(this.#bindings.SIMULATED_COURIERS.includes(shown) ? CourierCode.FAKE : shown);
  }

  withCode(code: CourierCode): Courier | null {
    const adapter = this.#adapters.get(code) ?? this.#newAdapter(code);
    if (adapter !== null) this.#adapters.set(code, adapter);
    return adapter;
  }

  #newAdapter(code: CourierCode): Courier | null {
    const now = () => new Date();
    if (code === CourierCode.FAKE) {
      // shortcut: nothing reads the fake courier's signed pushes, use a stored secret when something must
      return new FakeCourier({ store: this.#fakeOrders, now, pushSecret: crypto.randomUUID() });
    }
    const settings = spxAccountFrom(this.#bindings);
    if ('missing' in settings) {
      console.error({ event: 'courier-not-configured', courier: code, missing: settings.missing });
      return null;
    }
    return new SpxCourier({ account: settings.account, fetch: (input, init) => fetch(input, init), now });
  }
}
