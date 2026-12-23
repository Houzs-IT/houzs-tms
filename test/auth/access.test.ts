import { PositionCohort } from '@houzs-it/auth';
import { describe, expect, it } from 'vitest';
import { courierAccess, CourierNeed } from '../../src/auth/access';
import type { PassClaims } from '../../src/auth/pass';
import { AccessRefusal } from '../../src/auth/refusals';
import { operationsClaims } from './passes';

const VIEW = 'scm.do.courier_view';
const MANAGE = 'scm.do.courier_manage';
const LOAD = 'scm.do.load';

const staff = (capabilities: string[], overrides: Partial<PassClaims>) =>
  operationsClaims({ position_capabilities: capabilities, scm_config_writer: false, ...overrides });

function allowedNeeds(claims: PassClaims): CourierNeed[] {
  return Object.values(CourierNeed).filter((need) => courierAccess(claims, need).ok);
}

describe('courierAccess (D10)', () => {
  it.each([
    ['no tick', [], []],
    ['Courier view', [VIEW], [CourierNeed.VIEW]],
    ['Courier manage alone', [MANAGE], [CourierNeed.VIEW, CourierNeed.MANAGE, CourierNeed.AWB_SCAN, CourierNeed.READ_SETTINGS]],
    ['Load', [LOAD], [CourierNeed.AWB_SCAN]],
    ['Courier view and Load', [VIEW, LOAD], [CourierNeed.VIEW, CourierNeed.AWB_SCAN]],
    ['other DO ticks', ['scm.do.dispatch', 'scm.do.revert', 'scm.do.problems'], []],
  ])('a position with %s may do exactly its own endpoints', (_label, capabilities, needs) => {
    expect(allowedNeeds(staff(capabilities, {}))).toEqual(needs);
  });

  it('lets a settings writer read and change the settings, and nothing else', () => {
    expect(allowedNeeds(staff([], { scm_config_writer: true }))).toEqual([CourierNeed.READ_SETTINGS, CourierNeed.CHANGE_SETTINGS]);
  });

  it.each([
    [CourierNeed.VIEW, AccessRefusal.NEEDS_COURIER_VIEW],
    [CourierNeed.MANAGE, AccessRefusal.NEEDS_COURIER_MANAGE],
    [CourierNeed.AWB_SCAN, AccessRefusal.NEEDS_LOAD],
    [CourierNeed.READ_SETTINGS, AccessRefusal.NEEDS_SETTINGS_READ],
    [CourierNeed.CHANGE_SETTINGS, AccessRefusal.NEEDS_CONFIG_WRITE],
  ])('says what is missing for %s', (need, reason) => {
    expect(courierAccess(staff([], {}), need)).toEqual({ ok: false, reason });
  });

  it.each([
    ['full page access', { position_name: 'HR Manager', page_access: { scm: 'full', 'scm.sales.delivery': 'full', 'scm.sales.orders': 'full' } }],
    ['view of every SO', { permissions: ['scm.access', 'scm.so.view_all'] }],
  ])('refuses a position with %s and no tick', (_label, overrides) => {
    expect(allowedNeeds(staff([], overrides))).toEqual([]);
  });

  it.each([
    ['position policy says sales', { position_policy: { cohort: PositionCohort.SALES } }],
    ['department name contains sales', { department_name: 'Sales KL' }],
    ['position name starts with sales', { department_name: null, position_name: 'Sales Director' }],
  ])('refuses Sales staff even with every tick (%s)', (_label, overrides) => {
    const sales = staff([VIEW, MANAGE, LOAD], { scm_config_writer: true, ...overrides });
    for (const need of Object.values(CourierNeed)) expect(courierAccess(sales, need)).toEqual({ ok: false, reason: AccessRefusal.SALES_STAFF });
  });

  it('refuses a ticked position with no SCM access, and counts any granted SCM page as SCM access', () => {
    expect(courierAccess(staff([MANAGE], { permissions: [], page_access: {} }), CourierNeed.MANAGE)).toEqual({ ok: false, reason: AccessRefusal.NO_SCM_ACCESS });
    expect(courierAccess(staff([MANAGE], { permissions: [], page_access: { 'scm.warehouse': 'view' } }), CourierNeed.MANAGE)).toEqual({ ok: true });
  });

  it('lets a wildcard holder do everything with no tick, Sales or not', () => {
    expect(allowedNeeds(staff([], { permissions: ['*'], department_name: 'Sales', page_access: {} }))).toEqual(Object.values(CourierNeed));
  });
});
