export function isTextList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  );
}

/**
 * Parses a list stored as JSON text in the config table. Returns `fallback`
 * when nothing is stored and `null` when the stored value is not a list of
 * non-empty text, so callers can refuse to use it.
 */
export function parseStoredTextList(raw: string | undefined, fallback: string[]): string[] | null {
  if (raw === undefined) return fallback;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return isTextList(value) ? value : null;
}

export function stringsOnly(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
