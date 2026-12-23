interface HeldRequest {
  headers: Headers;
  answer: () => Promise<void>;
  fail: () => void;
}

/** A fetch whose requests stay open until the test answers them, so a test can count how many are open at once. */
export class HeldFetch {
  mostOpen = 0;
  started = 0;
  readonly #answerWith: typeof fetch;
  readonly #isHeld: (body: string) => boolean;
  readonly #arrived: HeldRequest[] = [];
  readonly #waiting: ((request: HeldRequest) => void)[] = [];
  #open = 0;

  constructor(options: { answerWith: typeof fetch; isHeld: (body: string) => boolean }) {
    this.#answerWith = options.answerWith;
    this.#isHeld = options.isHeld;
  }

  readonly fetch: typeof fetch = (input, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    if (!this.#isHeld(body)) return this.#answerWith(input, init);
    this.started += 1;
    this.#open += 1;
    this.mostOpen = Math.max(this.mostOpen, this.#open);
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    const held: HeldRequest = {
      headers: new Headers(init?.headers),
      answer: async () => {
        const response = await this.#answerWith(input, init);
        this.#open -= 1;
        resolve(response);
      },
      fail: () => {
        this.#open -= 1;
        reject(new TypeError('connection reset'));
      },
    };
    const next = this.#waiting.shift();
    if (next === undefined) this.#arrived.push(held);
    else next(held);
    return promise;
  };

  next(): Promise<HeldRequest> {
    const held = this.#arrived.shift();
    return held === undefined ? new Promise((resolve) => this.#waiting.push(resolve)) : Promise.resolve(held);
  }

  async take(count: number): Promise<HeldRequest[]> {
    const taken: HeldRequest[] = [];
    while (taken.length < count) taken.push(await this.next());
    return taken;
  }

  async answerLastFirst(total: number, atOnce: number): Promise<void> {
    const open = await this.take(Math.min(total, atOnce));
    for (let answered = 0; answered < total; answered += 1) {
      await open.pop()?.answer();
      if (this.started < total || this.#arrived.length > 0) open.push(await this.next());
    }
  }
}
