/** Orca refuses responses over 1 MiB. The rest is room for the fields around the long lists. */
export const RESPONSE_BUDGET = 900 * 1024;

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** How many of the first `items` fit in `budget` bytes of JSON. */
export function fitting(items: unknown[], budget: number): number {
  let used = 0;
  const end = items.findIndex((item) => (used += jsonBytes(item) + 1) > budget);
  return end === -1 ? items.length : end;
}
