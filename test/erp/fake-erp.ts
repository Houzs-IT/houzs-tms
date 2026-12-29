import spec from '../../contracts/erp-internal.openapi.json';
import type { ErpBindings } from '../../src/erp/client';

export const TEST_SERVICE_TOKEN = 'tms-test-only-service-token-not-a-secret';

/** The ERP's own example answer in the contract. */
export const CONTRACT_WAREHOUSES = spec.paths['/warehouses'].get.responses['200'].content['application/json'].example;

/** The ERP's own example answer of endpoint 1, a parcel with goods of two SOs. */
export const CONTRACT_DO_LINES = spec.paths['/delivery-orders/lines'].get.responses['200'].content['application/json'].example;

/** The ERP's own example answer of endpoint 2. */
export const CONTRACT_SO_DOS = spec.paths['/sales-orders/{soNumber}/postage-delivery-orders'].get.responses['200'].content['application/json'].example;

/** The ERP's own example answer of endpoint 4. */
export const CONTRACT_DRAFTS = spec.paths['/delivery-orders/postage-drafts'].post.responses['201'].content['application/json'].example;

/** The ERP's own example refusal of endpoint 4: two SOs whose addresses are written differently. */
export const CONTRACT_ADDRESSES_DIFFER = spec.components.responses.CreateConflict.content['application/json'].examples.addresses_differ.value;

/** The ERP's own example answer of endpoint 9: one confirmed, one refused. */
export const CONTRACT_CONFIRMED = spec.paths['/delivery-orders/postage-confirmed'].post.responses['200'].content['application/json'].example;

/** An ERP that answers as told and keeps the requests it got. */
export function fakeErp(answer: (request: Request) => Response | Promise<Response>): { bindings: ErpBindings; requests: Request[] } {
  const requests: Request[] = [];
  return {
    requests,
    bindings: {
      TMS_SERVICE_TOKEN: TEST_SERVICE_TOKEN,
      HOUZS_ERP: {
        fetch: async (input, init) => {
          const request = new Request(input, init);
          requests.push(request);
          return answer(request);
        },
      },
    },
  };
}
