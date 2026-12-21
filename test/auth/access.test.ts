import { describe, expect, it } from 'vitest';
import { courierAccess, CourierNeed } from '../../src/auth/access';
import { PositionCohort } from '../../src/auth/pass';
import { operationsClaims } from './passes';
import { AccessRefusal } from '../../src/auth/refusals';

const viewer = (overrides: Parameters<typeof operationsClaims>[0]) =>
  operationsClaims({ position_name: 'Operation Executive', page_access: { 'scm.sales.delivery': 'view' }, ...overrides });

describe('courierAccess', () => {
  it('lets a wildcard holder do everything, Sales or not', () => {
    const owner = operationsClaims({ permissions: ['*'], department_name: 'Sales', page_access: {} });
    for (const need of Object.values(CourierNeed)) expect(courierAccess(owner, need)).toEqual({ ok: true });
  });

  it.each([
    ['position policy says sales', { position_policy: { cohort: PositionCohort.SALES, can_write_config: false } }],
    ['department name contains sales', { department_name: 'Sales KL' }],
    ['position name starts with sales', { department_name: null, position_name: 'Sales Director' }],
  ])('refuses Sales staff even with edit access (%s)', (_label, overrides) => {
    expect(courierAccess(operationsClaims(overrides), CourierNeed.VIEW)).toEqual({ ok: false, reason: AccessRefusal.SALES_STAFF });
  });

  it('refuses a user with no SCM access at all', () => {
    expect(courierAccess(operationsClaims({ permissions: [], page_access: {} }), CourierNeed.VIEW)).toEqual({ ok: false, reason: AccessRefusal.NO_SCM_ACCESS });
  });

  it('counts any granted SCM page as SCM access', () => {
    expect(courierAccess(viewer({ permissions: [] }), CourierNeed.VIEW)).toEqual({ ok: true });
  });

  it('lets a viewer read but not change', () => {
    expect(courierAccess(viewer({}), CourierNeed.VIEW)).toEqual({ ok: true });
    expect(courierAccess(viewer({}), CourierNeed.EDIT)).toEqual({ ok: false, reason: AccessRefusal.NEEDS_EDIT });
  });

  it('lets view on Sales Orders stand in for view on Delivery Orders', () => {
    expect(courierAccess(viewer({ page_access: { 'scm.sales.orders': 'view' } }), CourierNeed.VIEW)).toEqual({ ok: true });
  });

  it('refuses a user whose matrix sets Delivery Orders to none', () => {
    expect(courierAccess(viewer({ page_access: { 'scm.sales.delivery': 'none', 'scm.inventory': 'view' } }), CourierNeed.VIEW)).toEqual({ ok: false, reason: AccessRefusal.NEEDS_VIEW });
  });

  it('skips the page matrix for a position whose SCM matrix is not set up (HC-0305)', () => {
    expect(courierAccess(viewer({ scm_l2_configured: false, page_access: {} }), CourierNeed.EDIT)).toEqual({ ok: true });
  });

  it('lets the scan through with the load capability and no edit access', () => {
    const loader = viewer({ position_capabilities: ['scm.do.load'] });
    expect(courierAccess(loader, CourierNeed.AWB_SCAN)).toEqual({ ok: true });
    expect(courierAccess(viewer({}), CourierNeed.AWB_SCAN)).toEqual({ ok: false, reason: AccessRefusal.NEEDS_EDIT });
  });

  it.each([
    ['the flat permission', { position_name: 'Storekeeper', permissions: ['scm.access', 'scm.config.write'] }, true],
    ['a config-write position by name', { position_name: 'logistic  admin' }, true],
    ['a position policy row with config write', { position_name: 'Clerk', position_policy: { cohort: PositionCohort.FULL, can_write_config: true } }, true],
    ['a god position policy row', { position_name: 'Clerk', position_policy: { cohort: PositionCohort.GOD, can_write_config: false } }, true],
    ['a position policy row without config write', { position_policy: { cohort: PositionCohort.FULL, can_write_config: false } }, false],
    ['a restricted position row even with the right name', { position_policy: { cohort: PositionCohort.RESTRICTED, can_write_config: true } }, false],
    ['an ordinary position', { position_name: 'Storekeeper' }, false],
  ])('settings: %s', (_label, overrides, allowed) => {
    expect(courierAccess(operationsClaims(overrides), CourierNeed.CHANGE_SETTINGS).ok).toBe(allowed);
  });
});
