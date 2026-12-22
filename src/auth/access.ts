import {
  AccessLevel,
  PositionCapability,
  areaMeets,
  hasPositionCapability,
  hasScmUmbrella,
  hasWildcard,
  isSalesCohort,
  scmAreaEnforced,
} from '@houzs-it/auth';
import type { PassClaims } from './pass';
import { AccessRefusal } from './refusals';

/** What a courier endpoint needs (D10). */
export enum CourierNeed {
  VIEW = 'view',
  EDIT = 'edit',
  AWB_SCAN = 'awb_scan',
  CHANGE_SETTINGS = 'change_settings',
}

export type AccessVerdict = { ok: true } | { ok: false; reason: AccessRefusal };

const DELIVERY_AREA = 'scm.sales.delivery';
const ORDERS_AREA = 'scm.sales.orders';

function deliveryAreaAccess(claims: PassClaims, required: AccessLevel.VIEW | AccessLevel.EDIT): AccessVerdict {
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
      return claims.scm_config_writer ? { ok: true } : { ok: false, reason: AccessRefusal.NEEDS_CONFIG_WRITE };
    case CourierNeed.AWB_SCAN:
      if (hasPositionCapability(claims, PositionCapability.DO_LOAD)) return { ok: true };
      return deliveryAreaAccess(claims, AccessLevel.EDIT);
    case CourierNeed.VIEW:
      return deliveryAreaAccess(claims, AccessLevel.VIEW);
    case CourierNeed.EDIT:
      return deliveryAreaAccess(claims, AccessLevel.EDIT);
  }
}
