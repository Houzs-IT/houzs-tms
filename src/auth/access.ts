import type { PassClaims } from './pass';

/** What an endpoint needs (D10). `scan` is the AWB scan; `settings` is changing courier settings. */
export type CourierNeed = 'view' | 'edit' | 'scan' | 'settings';

export type AccessVerdict = { ok: true } | { ok: false; reason: 'sales_staff' | 'no_scm_access' | 'needs_view' | 'needs_edit' | 'needs_config_write' };

type AccessLevel = 'none' | 'partial' | 'view' | 'edit' | 'full';

const DELIVERY_AREA = 'scm.sales.delivery';
const ORDERS_AREA = 'scm.sales.orders';

const LEVEL_RANK: Readonly<Record<AccessLevel, number>> = { none: 0, partial: 1, view: 1, edit: 2, full: 3 };

const CONFIG_WRITE_POSITIONS: ReadonlySet<string> = new Set(
  ['Procurement/Purchasing', 'Operation Manager', 'Operation Executive', 'Logistic Admin', 'Super Admin'].map(normalisePosition),
);

function normalisePosition(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function rank(level: string | undefined): number {
  return level !== undefined && level in LEVEL_RANK ? LEVEL_RANK[level as AccessLevel] : 0;
}

function areaMeets(claims: PassClaims, area: string, required: 'view' | 'edit'): boolean {
  return rank(claims.page_access[area]) >= LEVEL_RANK[required];
}

const hasWildcard = (claims: PassClaims): boolean => claims.permissions.includes('*');

/** Houzs-ERP services/salesJdAccess.ts `isSalesCohort`. */
export function isSalesCohort(claims: PassClaims): boolean {
  if (claims.position_policy) return claims.position_policy.cohort === 'sales';
  if ((claims.department_name ?? '').toLowerCase().includes('sales')) return true;
  return /^sales/i.test((claims.position_name ?? '').trim());
}

/** Houzs-ERP services/scmUmbrella.ts `hasScmUmbrella`. */
export function hasScmUmbrella(claims: PassClaims): boolean {
  if (hasWildcard(claims) || claims.permissions.includes('scm.access')) return true;
  return Object.entries(claims.page_access).some(([area, level]) => area.startsWith('scm') && level !== 'none');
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
  if (row) return row.cohort === 'god' || (row.cohort === 'full' && row.can_write_config);
  if (isSalesCohort(claims)) return false;
  return CONFIG_WRITE_POSITIONS.has(normalisePosition(claims.position_name ?? ''));
}

/** D10 for the courier endpoints: the ERP's DO area guard, with Sales staff refused outright (owner 2026-12-21: Sales use the ERP's DO pages). */
export function courierAccess(claims: PassClaims, need: CourierNeed): AccessVerdict {
  if (hasWildcard(claims)) return { ok: true };
  if (isSalesCohort(claims)) return { ok: false, reason: 'sales_staff' };
  if (!hasScmUmbrella(claims)) return { ok: false, reason: 'no_scm_access' };
  if (need === 'settings') return canWriteScmConfig(claims) ? { ok: true } : { ok: false, reason: 'needs_config_write' };
  if (need === 'scan' && hasPositionCapability(claims, 'scm.do.load')) return { ok: true };
  if (!scmAreaEnforced(claims, DELIVERY_AREA)) return { ok: true };
  if (need === 'view') {
    return areaMeets(claims, DELIVERY_AREA, 'view') || areaMeets(claims, ORDERS_AREA, 'view') ? { ok: true } : { ok: false, reason: 'needs_view' };
  }
  return areaMeets(claims, DELIVERY_AREA, 'edit') ? { ok: true } : { ok: false, reason: 'needs_edit' };
}
