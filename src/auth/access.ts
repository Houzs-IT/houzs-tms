import { PositionCapability, hasPositionCapability, hasScmUmbrella, hasWildcard, isSalesCohort } from '@houzs-it/auth';
import type { PassClaims } from './pass';
import { AccessRefusal } from './refusals';

/** What a courier endpoint needs (D10). */
export enum CourierNeed {
  VIEW = 'view',
  MANAGE = 'manage',
  AWB_SCAN = 'awb_scan',
  READ_SETTINGS = 'read_settings',
  CHANGE_SETTINGS = 'change_settings',
}

export type AccessVerdict = { ok: true } | { ok: false; reason: AccessRefusal };

function missingForNeed(claims: PassClaims, need: CourierNeed): AccessRefusal | null {
  const canManage = hasPositionCapability(claims, PositionCapability.DO_COURIER_MANAGE);
  switch (need) {
    case CourierNeed.VIEW:
      return canManage || hasPositionCapability(claims, PositionCapability.DO_COURIER_VIEW) ? null : AccessRefusal.NEEDS_COURIER_VIEW;
    case CourierNeed.MANAGE:
      return canManage ? null : AccessRefusal.NEEDS_COURIER_MANAGE;
    case CourierNeed.AWB_SCAN:
      return canManage || hasPositionCapability(claims, PositionCapability.DO_LOAD) ? null : AccessRefusal.NEEDS_LOAD;
    case CourierNeed.READ_SETTINGS:
      return canManage || claims.scm_config_writer ? null : AccessRefusal.NEEDS_SETTINGS_READ;
    case CourierNeed.CHANGE_SETTINGS:
      return claims.scm_config_writer ? null : AccessRefusal.NEEDS_CONFIG_WRITE;
  }
}

/** D10: `*` passes, Sales staff are refused, SCM access is required, then the position's own courier tick decides. Page access to DOs does not. */
export function courierAccess(claims: PassClaims, need: CourierNeed): AccessVerdict {
  if (hasWildcard(claims)) return { ok: true };
  if (isSalesCohort(claims)) return { ok: false, reason: AccessRefusal.SALES_STAFF };
  if (!hasScmUmbrella(claims)) return { ok: false, reason: AccessRefusal.NO_SCM_ACCESS };
  const reason = missingForNeed(claims, need);
  return reason === null ? { ok: true } : { ok: false, reason };
}
