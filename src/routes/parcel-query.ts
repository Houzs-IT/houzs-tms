import { CourierStatus, ProblemStatus } from '../courier/courier';

/** The status filter's word for a parcel with no courier order yet, on a DO that is not cancelled. */
export const NOT_BOOKED = 'NOT_BOOKED';

/** The status filter's word for a packed parcel that the courier did not collect in time (D19). */
export const PICKUP_LATE = 'PICKUP_LATE';

export type StatusFilter = CourierStatus | ProblemStatus | typeof NOT_BOOKED | typeof PICKUP_LATE;

/** What the list was asked for. `search` is empty and `statuses` is empty when not used. */
export interface ParcelQuery {
  search: string;
  statuses: StatusFilter[];
  page: number;
}

const LONGEST_SEARCH = 100;
const LAST_PAGE = 10_000;
const FILTERS: ReadonlyMap<string, StatusFilter> = new Map<string, StatusFilter>([
  [NOT_BOOKED, NOT_BOOKED],
  [PICKUP_LATE, PICKUP_LATE],
  ...[...Object.values(CourierStatus), ...Object.values(ProblemStatus)].map((status) => [status, status] as const),
]);

/** Reads `search`, `status` and `page` from the address. Status is comma-separated, in any case (D6). */
export function readParcelQuery(params: URLSearchParams): { query: ParcelQuery } | { problem: string } {
  const search = (params.get('search') ?? '').trim();
  if (search.length > LONGEST_SEARCH) return { problem: `Search is longer than ${String(LONGEST_SEARCH)} characters.` };
  const pageText = params.get('page') ?? '1';
  const page = /^\d{1,5}$/.test(pageText) ? Number(pageText) : 0;
  if (page < 1 || page > LAST_PAGE) return { problem: `Page must be a whole number from 1 to ${String(LAST_PAGE)}.` };
  const words = (params.get('status') ?? '')
    .split(',')
    .map((word) => word.trim().toUpperCase())
    .filter((word) => word !== '');
  const statuses: StatusFilter[] = [];
  for (const word of words) {
    const status = FILTERS.get(word);
    if (status === undefined) return { problem: `Status must be one of ${[...FILTERS.keys()].join(', ')}.` };
    statuses.push(status);
  }
  return { query: { search, statuses, page } };
}
