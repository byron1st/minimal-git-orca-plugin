import { createHash } from "node:crypto";

/** Stands for a value that is only compared with a later one. */
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
