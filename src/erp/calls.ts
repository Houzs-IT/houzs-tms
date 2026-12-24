const MOST_CALLS = 30;

/**
 * Counts the calls to the ERP in one run of the Worker: a request, a delivery of the queue or a run of the timer.
 * Cloudflare allows 32 Worker invocations in one run, the TMS itself is one of them, and every later call over the service binding throws.
 * Everything in one run shares one counter. When `takeOne` is false, the call must not be made.
 */
export class ErpCalls {
  #left = MOST_CALLS;

  hasRoomFor(calls: number): boolean {
    return this.#left >= calls;
  }

  takeOne(): boolean {
    if (this.#left === 0) return false;
    this.#left -= 1;
    return true;
  }
}
