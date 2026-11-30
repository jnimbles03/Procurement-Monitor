export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Parses watchlist search terms from a request body. Accepts an array of
 * strings or a comma-separated string; a missing value means no terms.
 * Returns null for anything else so the caller can reject the request.
 */
export function parseSearchTermsInput(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") {
    return value.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (isStringArray(value)) return value;
  return null;
}

/**
 * Returns only the string entries of a stored term list. Rows and config
 * values written before input validation may still hold other JSON types.
 */
export function textTerms(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

export function parseStoredTerms(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  try {
    return textTerms(JSON.parse(raw));
  } catch {
    return [];
  }
}
