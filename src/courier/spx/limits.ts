import type { CourierLimits } from '../courier';

/** SPX's published limits for Malaysia. */
export const SPX_LIMITS: CourierLimits = {
  weightOverG: 100,
  maxWeightG: 30_000,
  maxSideMm: 1_250,
  maxOrderRefLength: 31,
  maxNameLength: 64,
  maxAddressLength: 256,
};

/** The most parcels SPX takes in one create, find, cancel or fee request. */
export const SPX_BATCH_SIZE = 100;

/** The most labels in one request. SPX says 30 on its API list and 100 on the label page; 30 is allowed by both. */
export const SPX_LABEL_BATCH_SIZE = 30;

/** The most requests open to SPX at once. Cloudflare makes any more wait while their time limit is already running. */
export const SPX_MOST_REQUESTS_AT_ONCE = 6;

export const SPX_MAX_ITEM_NAME_LENGTH = 256;
