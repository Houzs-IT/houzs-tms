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
    ['position policy says sales', { position_policy: { cohort: PositionCohort.SALES } }],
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

  it('lets settings be changed only when the pass says the user may write SCM config (erp-02)', () => {
    expect(courierAccess(operationsClaims({ scm_config_writer: true }), CourierNeed.CHANGE_SETTINGS)).toEqual({ ok: true });
    expect(courierAccess(operationsClaims({ scm_config_writer: false }), CourierNeed.CHANGE_SETTINGS)).toEqual({ ok: false, reason: AccessRefusal.NEEDS_CONFIG_WRITE });
  });
});
