import { isRecord } from '../courier/json';
import { isUuid } from '../erp/client';
import { MAX_PARCELS, parcelProblem } from './booking-body';

/** The parcels to print. `printAnyway` is what staff chose for those that may still be cancelled. */
export interface LabelRequest {
  doIds: string[];
  printAnyway: boolean;
}

/** Reads the body that asks for labels. An id sent twice counts once. */
export function readLabelRequest(body: unknown): LabelRequest | { problems: string[] } {
  const fields = isRecord(body) ? body : {};
  const list = fields['doIds'];
  const printAnyway = fields['printAnyway'];
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_PARCELS) return { problems: [`Send 1 to ${String(MAX_PARCELS)} parcels at a time.`] };
  if (typeof printAnyway !== 'boolean') return { problems: ['printAnyway must be true or false.'] };
  const doIds = new Set<string>();
  const problems: string[] = [];
  for (const [index, id] of list.entries()) {
    if (typeof id === 'string' && isUuid(id)) doIds.add(id.toLowerCase());
    else problems.push(parcelProblem(index, ['The delivery order id is not valid.']));
  }
  return problems.length > 0 ? { problems } : { doIds: [...doIds], printAnyway };
}
