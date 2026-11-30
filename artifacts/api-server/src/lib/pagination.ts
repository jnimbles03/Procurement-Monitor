/**
 * Parses a query-string page size. Returns null when the value is not a
 * positive integer so the caller can reject it; values above `max` are clamped.
 */
export function parsePageLimit(value: unknown, fallback: number, max: number): number | null {
  if (value === undefined) return Math.min(fallback, max);
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  if (n < 1) return null;
  return Math.min(n, max);
}

/** Parses a query-string offset. Returns null unless it is a non-negative integer. */
export function parsePageOffset(value: unknown): number | null {
  if (value === undefined) return 0;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}
