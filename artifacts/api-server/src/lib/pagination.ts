export const MAX_PAGE_SIZE = 200;

export type ParsedQueryInt = { ok: true; value: number } | { ok: false; error: string };

// Only a single plain decimal string is accepted: arrays from repeated keys,
// signs, whitespace, decimals, and values above `max` are all refused so the
// database never sees a limit or offset the caller could use to widen a page.
export function parseQueryInt(
  value: unknown,
  name: string,
  { fallback, max }: { fallback: number; max: number },
): ParsedQueryInt {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== "string" || !/^\d{1,16}$/.test(value)) {
    return { ok: false, error: `${name} must be a non-negative integer` };
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n > max) {
    return { ok: false, error: `${name} must be between 0 and ${max}` };
  }
  return { ok: true, value: n };
}
