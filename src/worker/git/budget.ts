import { MAX_CHANGED_FILES } from "../../protocol";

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

/** The first of `files`, as many as a list in a response takes. */
export function firstPaths(files: string[], budget: number): string[] {
  const first = files.slice(0, MAX_CHANGED_FILES);
  return first.slice(0, fitting(first, budget));
}

/** Linux takes no single argument over 128 KiB, and over SSH the whole command is one. */
const BATCH_LENGTH = 32 * 1024;

/** An SSH server opens ten sessions on one connection by default, and other commands need some of them. */
const AT_ONCE = 4;

/** Runs `run` for as many batches of paths as it takes to pass them as arguments, a few at a time. */
export async function mapBatches<T>(paths: string[], run: (batch: string[]) => Promise<T>): Promise<T[]> {
  const batches = inBatches(paths);
  const results: T[] = [];
  let next = 0;
  const work = async () => {
    while (next < batches.length) {
      const index = next++;
      results[index] = await run(batches[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, batches.length) }, work));
  return results;
}

/** Splits paths over as many commands as it takes to pass them as arguments. */
export function inBatches(paths: string[]): string[][] {
  const batches: string[][] = [];
  let left = 0;
  for (const path of paths) {
    left -= path.length + 1;
    if (left < 0 || batches.length === 0) {
      batches.push([]);
      left = BATCH_LENGTH - path.length;
    }
    batches[batches.length - 1].push(path);
  }
  return batches;
}
