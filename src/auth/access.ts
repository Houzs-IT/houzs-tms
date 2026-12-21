import { PositionCohort, type PassClaims } from './pass';
import { AccessRefusal } from './refusals';

/** What a courier endpoint needs (D10). */
export enum CourierNeed {
  VIEW = 'view',
  EDIT = 'edit',
  AWB_SCAN = 'awb_scan',
  CHANGE_SETTINGS = 'change_settings',
}

export type AccessVerdict = { ok: true } | { ok: false; reason: AccessRefusal };

/** The ERP's page-access levels, as `page_access` carries them. */
export enum AccessLevel {
  NONE = 'none',
  PARTIAL = 'partial',
  VIEW = 'view',
  EDIT = 'edit',
  FULL = 'full',
}

const DELIVERY_AREA = 'scm.sales.delivery';
const ORDERS_AREA = 'scm.sales.orders';

const LEVELS_BY_NAME: ReadonlyMap<string, AccessLevel> = new Map(Object.values(AccessLevel).map((level) => [level, level]));

function toAccessLevel(raw: string | undefined): AccessLevel | undefined {
  return raw === undefined ? undefined : LEVELS_BY_NAME.get(raw);
}

const LEVEL_RANK: ReadonlyMap<AccessLevel, number> = new Map([
  [AccessLevel.NONE, 0],
  [AccessLevel.PARTIAL, 1],
  [AccessLevel.VIEW, 1],
  [AccessLevel.EDIT, 2],
  [AccessLevel.FULL, 3],
]);

const CONFIG_WRITE_POSITIONS: ReadonlySet<string> = new Set(
  ['Procurement/Purchasing', 'Operation Manager', 'Operation Executive', 'Logistic Admin', 'Super Admin'].map(normalisePosition),
);

function normalisePosition(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function rank(level: AccessLevel | undefined): number {
  return level === undefined ? 0 : (LEVEL_RANK.get(level) ?? 0);
}

type RequiredLevel = AccessLevel.VIEW | AccessLevel.EDIT;

function areaMeets(claims: PassClaims, area: string, required: RequiredLevel): boolean {
  return rank(toAccessLevel(claims.page_access[area])) >= rank(required);
}

const hasWildcard = (claims: PassClaims): boolean => claims.permissions.includes('*');

/** Houzs-ERP services/salesJdAccess.ts `isSalesCohort`. */
export function isSalesCohort(claims: PassClaims): boolean {
  if (claims.position_policy) return claims.position_policy.cohort === PositionCohort.SALES;
  if ((claims.department_name ?? '').toLowerCase().includes('sales')) return true;
  return /^sales/i.test((claims.position_name ?? '').trim());
}

/** Houzs-ERP services/scmUmbrella.ts `hasScmUmbrella`. */
export function hasScmUmbrella(claims: PassClaims): boolean {
  if (hasWildcard(claims) || claims.permissions.includes('scm.access')) return true;
  return Object.entries(claims.page_access).some(([area, level]) => area.startsWith('scm') && toAccessLevel(level) !== AccessLevel.NONE);
}

/** Houzs-ERP services/scmAreaEnforced.ts `scmAreaEnforced` (HC-0305). */
export function scmAreaEnforced(claims: PassClaims, area: string): boolean {
  if (claims.scm_l2_configured) return true;
  return claims.scm_finance_configured && (area === 'scm.finance' || area.startsWith('scm.finance.'));
}

/** Houzs-ERP services/positionCapabilities.ts `hasPositionCapability`. */
export function hasPositionCapability(claims: PassClaims, capability: string): boolean {
  return hasWildcard(claims) || claims.position_capabilities.includes(capability);
}

/** Houzs-ERP services/positionPolicy.ts `userCanWriteScmConfig`: flat permission, or the position policy row, or the position-name rule. */
export function canWriteScmConfig(claims: PassClaims): boolean {
  if (hasWildcard(claims) || claims.permissions.includes('scm.config.write')) return true;
  const row = claims.position_policy;
  if (row) return row.cohort === PositionCohort.GOD || (row.cohort === PositionCohort.FULL && row.can_write_config);
  if (isSalesCohort(claims)) return false;
  return CONFIG_WRITE_POSITIONS.has(normalisePosition(claims.position_name ?? ''));
}

function deliveryAreaAccess(claims: PassClaims, required: RequiredLevel): AccessVerdict {
  if (!scmAreaEnforced(claims, DELIVERY_AREA)) return { ok: true };
  if (required === AccessLevel.VIEW) {
    return areaMeets(claims, DELIVERY_AREA, AccessLevel.VIEW) || areaMeets(claims, ORDERS_AREA, AccessLevel.VIEW) ? { ok: true } : { ok: false, reason: AccessRefusal.NEEDS_VIEW };
  }
  return areaMeets(claims, DELIVERY_AREA, AccessLevel.EDIT) ? { ok: true } : { ok: false, reason: AccessRefusal.NEEDS_EDIT };
}

/** D10 for the courier endpoints: the ERP's DO area guard, with Sales staff refused outright (owner 2026-12-21: Sales use the ERP's DO pages). */
export function courierAccess(claims: PassClaims, need: CourierNeed): AccessVerdict {
  if (hasWildcard(claims)) return { ok: true };
  if (isSalesCohort(claims)) return { ok: false, reason: AccessRefusal.SALES_STAFF };
  if (!hasScmUmbrella(claims)) return { ok: false, reason: AccessRefusal.NO_SCM_ACCESS };
  switch (need) {
    case CourierNeed.CHANGE_SETTINGS:
      return canWriteScmConfig(claims) ? { ok: true } : { ok: false, reason: AccessRefusal.NEEDS_CONFIG_WRITE };
    case CourierNeed.AWB_SCAN:
      if (hasPositionCapability(claims, 'scm.do.load')) return { ok: true };
      return deliveryAreaAccess(claims, AccessLevel.EDIT);
    case CourierNeed.VIEW:
      return deliveryAreaAccess(claims, AccessLevel.VIEW);
    case CourierNeed.EDIT:
      return deliveryAreaAccess(claims, AccessLevel.EDIT);
  }
}
