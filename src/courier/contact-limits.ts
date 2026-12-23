import { CourierCode, type CourierLimits } from './courier';
import { FAKE_LIMITS } from './fake/fake-courier';
import { SPX_LIMITS } from './spx/limits';

const LIMITS_OF: Record<CourierCode, CourierLimits> = {
  [CourierCode.FAKE]: FAKE_LIMITS,
  [CourierCode.SPX]: SPX_LIMITS,
};

const shortest = (limit: 'maxNameLength' | 'maxAddressLength') => Math.min(...Object.values(LIMITS_OF).map((limits) => limits[limit]));

/** Name and address lengths that every courier accepts, for contacts saved before a courier is chosen. */
export const CONTACT_LIMITS = { maxNameLength: shortest('maxNameLength'), maxAddressLength: shortest('maxAddressLength') };
