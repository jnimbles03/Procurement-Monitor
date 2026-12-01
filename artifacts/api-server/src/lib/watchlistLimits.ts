import { count, sql } from "drizzle-orm";
import { db, watchlistEntriesTable, type WatchlistEntry } from "@workspace/db";

type NewWatchlistEntry = typeof watchlistEntriesTable.$inferInsert;

export const MAX_WATCHLIST_ROWS = 100;
export const MAX_PAGE_SIZE = 25;
export const MAX_TEXT_FIELD_LENGTH = 10_000;
export const MAX_SEARCH_TERMS = 50;
export const MAX_SEARCH_TERM_LENGTH = 500;
const MAX_PAGE = 1_000_000;

export class WatchlistFullError extends Error {
  constructor(readonly stored: number, readonly requested: number) {
    super(
      `The watchlist holds at most ${MAX_WATCHLIST_ROWS} entries; ${stored} are stored and ${requested} more were requested.`,
    );
  }
}

export interface Page {
  page: number;
  pageSize: number;
  offset: number;
}

function toInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = parseInt(String(Array.isArray(value) ? value[0] : value ?? fallback), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

export function parsePage(query: Record<string, unknown>): Page {
  const page = toInt(query.page, 1, MAX_PAGE, 1);
  const pageSize = toInt(query.pageSize, 1, MAX_PAGE_SIZE, MAX_PAGE_SIZE);
  return { page, pageSize, offset: (page - 1) * pageSize };
}

const TEXT_FIELDS = ["agency", "state", "tcv", "reason", "competitor", "rebidWindowStart", "rebidWindowEnd", "priority", "notes"] as const;

/** Returns a description of the first field that is too large to store, or null. */
export function oversizedField(values: Record<string, unknown>): string | null {
  for (const field of TEXT_FIELDS) {
    const value = values[field];
    if (value != null && String(value).length > MAX_TEXT_FIELD_LENGTH) {
      return `${field} is longer than ${MAX_TEXT_FIELD_LENGTH} characters`;
    }
  }
  const terms = values.searchTerms;
  if (Array.isArray(terms)) {
    if (terms.length > MAX_SEARCH_TERMS) return `searchTerms has more than ${MAX_SEARCH_TERMS} entries`;
    if (terms.some((term) => String(term).length > MAX_SEARCH_TERM_LENGTH)) {
      return `a search term is longer than ${MAX_SEARCH_TERM_LENGTH} characters`;
    }
  }
  return null;
}

/**
 * Inserts all rows or none. The table lock is taken before counting and is held until
 * commit, so concurrent inserts are serialized and cannot both fit under the cap.
 */
export async function insertWithinCap(rows: NewWatchlistEntry[]): Promise<WatchlistEntry[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE ${watchlistEntriesTable} IN SHARE ROW EXCLUSIVE MODE`);
    const [row] = await tx.select({ stored: count() }).from(watchlistEntriesTable);
    const stored = Number(row?.stored ?? 0);
    if (stored + rows.length > MAX_WATCHLIST_ROWS) {
      throw new WatchlistFullError(stored, rows.length);
    }
    return tx.insert(watchlistEntriesTable).values(rows).returning();
  });
}
