import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { CompanyCouriers, shownCourier, type CourierBindings } from '../../src/courier/company-couriers';
import { CourierCode } from '../../src/courier/courier';
import { MemoryOrderStore } from './memory-store';

const SPX_KEYS = { SPX_APP_ID: '1', SPX_APP_SECRET: 'test-only', SPX_USER_ID: '2', SPX_USER_SECRET: 'test-only' };
const bindings = (changes: Partial<CourierBindings>): CourierBindings => ({
  SPX_BASE_URL: 'https://spx.test',
  ACTIVE_COURIERS: { HOUZS: ['SPX'] },
  SIMULATED_COURIERS: [],
  ...changes,
});
const couriersOf = (companyCode: string, changes: Partial<CourierBindings>) => new CompanyCouriers({ bindings: bindings(changes), companyCode, fakeOrders: new MemoryOrderStore() });

describe('the couriers of a company', () => {
  it('has only the couriers listed for that company, and never the fake one', () => {
    expect(couriersOf('HOUZS', {}).active).toEqual([CourierCode.SPX]);
    expect(couriersOf('2990', {}).active).toEqual([]);
    expect(couriersOf('HOUZS', { ACTIVE_COURIERS: { HOUZS: ['FAKE', 'NEW'] } }).active).toEqual([]);
  });

  it('uses the fake for new orders only where SPX is simulated, and shows it as SPX', () => {
    const simulated = couriersOf('HOUZS', { SIMULATED_COURIERS: ['SPX'] }).forNewOrders(CourierCode.SPX);
    expect(simulated?.code).toBe(CourierCode.FAKE);
    expect(shownCourier(CourierCode.FAKE)).toBe(CourierCode.SPX);
    expect(couriersOf('HOUZS', SPX_KEYS).forNewOrders(CourierCode.SPX)?.code).toBe(CourierCode.SPX);
  });

  it('gives the same adapter each time, so SPX request limits hold for the whole request', () => {
    const couriers = couriersOf('HOUZS', SPX_KEYS);
    expect(couriers.withCode(CourierCode.SPX)).toBe(couriers.forNewOrders(CourierCode.SPX));
  });

  it('has no SPX without its keys, and logs their names only', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(couriersOf('HOUZS', { SPX_APP_ID: 'app-id-value' }).forNewOrders(CourierCode.SPX)).toBeNull();
    expect(JSON.stringify(log.mock.calls)).toContain('SPX_USER_SECRET');
    expect(JSON.stringify(log.mock.calls)).not.toContain('app-id-value');
    log.mockRestore();
  });

  it('never simulates a courier in production, and has none switched on yet', () => {
    const production = env as unknown as CourierBindings;
    expect(production.SIMULATED_COURIERS).toEqual([]);
    expect(production.ACTIVE_COURIERS).toEqual({});
  });
});
