/** The same things in a new order every time, so that one that always fails never keeps the rest waiting for good (D19). */
export function shuffled<T>(things: T[]): T[] {
  const keys = new Map(things.map((thing) => [thing, Math.random()]));
  return things.toSorted((one, other) => (keys.get(one) ?? 0) - (keys.get(other) ?? 0));
}
