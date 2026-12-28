import { isRecord } from '../courier/json';
import { isUuid } from '../erp/client';
import { MAX_PARCELS, parcelProblem } from './booking-body';

/** Reads the body that asks for labels. An id sent twice counts once. */
export function readLabelRequest(body: unknown): { doIds: string[] } | { problems: string[] } {
  const list: unknown = isRecord(body) ? body['doIds'] : null;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_PARCELS) return { problems: [`Send 1 to ${String(MAX_PARCELS)} parcels at a time.`] };
  const doIds = new Set<string>();
  const problems: string[] = [];
  for (const [index, id] of list.entries()) {
    if (typeof id === 'string' && isUuid(id)) doIds.add(id.toLowerCase());
    else problems.push(parcelProblem(index, ['The delivery order id is not valid.']));
  }
  return problems.length > 0 ? { problems } : { doIds: [...doIds] };
}
