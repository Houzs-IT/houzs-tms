import spec from '../../contracts/erp-internal.openapi.json';
import type { ErpBindings } from '../../src/erp/client';

export const TEST_SERVICE_TOKEN = 'tms-test-only-service-token-not-a-secret';

/** The ERP's own example answer in the contract. */
export const CONTRACT_WAREHOUSES = spec.paths['/warehouses'].get.responses['200'].content['application/json'].example;

/** An ERP that gives one answer and keeps the requests it got. */
export function fakeErp(answer: () => Response | Promise<Response>): { bindings: ErpBindings; requests: Request[] } {
  const requests: Request[] = [];
  return {
    requests,
    bindings: {
      TMS_SERVICE_TOKEN: TEST_SERVICE_TOKEN,
      HOUZS_ERP: {
        fetch: async (input, init) => {
          requests.push(new Request(input, init));
          return answer();
        },
      },
    },
  };
}
