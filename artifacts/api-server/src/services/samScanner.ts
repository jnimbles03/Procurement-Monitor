import axios from "axios";
import { db, pool } from "@workspace/db";
import {
  watchlistEntriesTable,
  alertsTable,
  scanLogsTable,
  configTable,
  type InsertAlert,
  type ScanLog,
} from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import { logger } from "../lib/logger";

const SAM_API_BASE = "https://api.sam.gov/opportunities/v2/search";

export const DEFAULT_SCAN_WINDOW_DAYS = 30;
export const MAX_SCAN_WINDOW_DAYS = 365;
export const MAX_SEARCH_KEYWORDS = 25;
export const MAX_NAICS_CODES = 10;
export const MAX_OPPORTUNITIES_PER_SCAN = 2000;
export const MIN_SCAN_INTERVAL_MS = 2000;
const SAM_PAGE_SIZE = 1000;
const SCAN_ADVISORY_LOCK_ID = 727_100_001;
const NAICS_CODE_PATTERN = /^\d{2,6}$/;

export function isValidScanWindowDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_SCAN_WINDOW_DAYS;
}

export function clampScanWindowDays(value: unknown): number {
  const days = typeof value === "number" ? value : parseInt(String(value), 10);
  if (!Number.isFinite(days) || days < 1) return DEFAULT_SCAN_WINDOW_DAYS;
  return Math.min(Math.floor(days), MAX_SCAN_WINDOW_DAYS);
}

export function isValidNaicsCode(value: unknown): boolean {
  return typeof value === "string" && NAICS_CODE_PATTERN.test(value.trim());
}

export function normalizeKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keywords = value
    .filter((keyword): keyword is string => typeof keyword === "string")
    .map((keyword) => keyword.trim())
    .filter((keyword) => keyword.length > 0);
  return [...new Set(keywords)];
}

export function normalizeNaicsCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const codes = value
    .filter((code): code is string => isValidNaicsCode(code))
    .map((code) => code.trim());
  return [...new Set(codes)];
}

function parseJsonList(raw: string | undefined): unknown {
  try {
    return JSON.parse(raw ?? "[]");
  } catch {
    return [];
  }
}

interface SamOpportunity {
  noticeId: string;
  title: string;
  solicitationNumber?: string;
  postedDate?: string;
  responseDeadLine?: string;
  fullParentPathName?: string;
  organizationName?: string;
  description?: string;
  uiLink?: string;
}

interface SamApiResponse {
  opportunitiesData?: SamOpportunity[];
  totalRecords?: number;
}

async function getConfig(): Promise<Record<string, string>> {
  const rows = await db.select().from(configTable);
  const config: Record<string, string> = {};
  for (const row of rows) {
    config[row.key] = row.value;
  }
  return config;
}

function formatDate(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const yyyy = d.getFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

function normalizeText(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

function scoreMatch(opportunityText: string, searchTerms: string[], globalKeywords: string[]): number {
  const oppWords = new Set(normalizeText(opportunityText));
  let score = 0;
  let termCount = 0;

  for (const term of searchTerms) {
    const termWords = normalizeText(term);
    if (termWords.length === 0) continue;
    termCount++;
    const matches = termWords.filter((w) => oppWords.has(w)).length;
    const termScore = matches / termWords.length;
    score = Math.max(score, termScore);
  }

  if (termCount === 0) return 0;

  const lowerOpp = opportunityText.toLowerCase();
  for (const kw of globalKeywords) {
    if (lowerOpp.includes(kw.toLowerCase())) {
      score += 0.2;
      break;
    }
  }

  return Math.min(1.0, score);
}

const MAX_RATE_LIMIT_RETRIES = 3;

// Fetches only the first page for a query: following offsets lets one scan
// pull an unbounded number of records into memory and drain the SAM.gov quota.
async function fetchSamOpportunities(
  params: Record<string, string>,
  apiKey: string,
  appendLog: (msg: string) => Promise<void>
): Promise<SamOpportunity[]> {
  let rateLimitRetries = 0;

  while (true) {
    const queryParams = {
      ...params,
      api_key: apiKey,
      limit: String(SAM_PAGE_SIZE),
      offset: "0",
    };

    try {
      await appendLog(`  Fetching up to ${SAM_PAGE_SIZE} results...`);
      const resp = await axios.get<SamApiResponse>(SAM_API_BASE, {
        params: queryParams,
        timeout: 30000,
      });

      const data = resp.data;
      const opps = (data.opportunitiesData ?? []).slice(0, SAM_PAGE_SIZE);
      await appendLog(`  Got ${opps.length} opportunities`);
      if ((data.totalRecords ?? 0) > opps.length) {
        await appendLog(
          `  SAM.gov reported ${data.totalRecords} matches; only the first ${opps.length} are scanned. Narrow the scan window or search terms to see the rest.`
        );
      }
      return opps;
    } catch (err: unknown) {
      if (axios.isAxiosError(err) && err.response?.status === 429) {
        rateLimitRetries++;
        if (rateLimitRetries > MAX_RATE_LIMIT_RETRIES) {
          await appendLog(`  Rate limited (429) — exceeded ${MAX_RATE_LIMIT_RETRIES} retries. Skipping this query.`);
          return [];
        }
        await appendLog(`  Rate limited (429). Waiting 60s... (retry ${rateLimitRetries}/${MAX_RATE_LIMIT_RETRIES})`);
        await new Promise((resolve) => setTimeout(resolve, 60000));
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      await appendLog(`  Error fetching SAM.gov: ${msg}`);
      return [];
    }
  }
}

export interface ScanRequest {
  scanWindowDays: number;
  useKeywords: boolean;
  useNaics: boolean;
}

export type ScanStartResult =
  | { started: true; scanLog: ScanLog; completion: Promise<void> }
  | { started: false; reason: "in_progress" | "cooldown" };

let scanInProgress = false;

/**
 * The only way to start a scan. Allows one scan at a time across processes
 * (via a session-level Postgres advisory lock held for the whole scan) and
 * refuses a new scan within MIN_SCAN_INTERVAL_MS of the previous one. The
 * scan log row is inserted only after both checks pass, while the lock is held.
 */
export async function startScan(request: ScanRequest, initialMessage: string): Promise<ScanStartResult> {
  if (scanInProgress) return { started: false, reason: "in_progress" };
  scanInProgress = true;

  let handedOff = false;
  try {
    const client = await pool.connect();
    let lockHeld = false;
    const releaseScanLock = async (): Promise<void> => {
      try {
        await client.query("SELECT pg_advisory_unlock($1)", [SCAN_ADVISORY_LOCK_ID]);
        client.release();
      } catch (err) {
        // Destroying the connection also drops the session-level advisory lock.
        client.release(err instanceof Error ? err : new Error(String(err)));
      }
    };
    try {
      const lock = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock($1) AS acquired",
        [SCAN_ADVISORY_LOCK_ID]
      );
      lockHeld = lock.rows[0]?.acquired === true;
      if (!lockHeld) return { started: false, reason: "in_progress" };

      const recent = await client.query(
        `SELECT 1 FROM scan_logs
         WHERE GREATEST(started_at, COALESCE(completed_at, started_at)) > now() - make_interval(secs => $1)
         LIMIT 1`,
        [MIN_SCAN_INTERVAL_MS / 1000]
      );
      if ((recent.rowCount ?? 0) > 0) return { started: false, reason: "cooldown" };

      const scanWindowDays = clampScanWindowDays(request.scanWindowDays);
      const [scanLog] = await db
        .insert(scanLogsTable)
        .values({
          scanWindowDays,
          status: "running",
          progressLog: `[${new Date().toISOString().substring(11, 19)}] ${initialMessage}`,
          totalOpportunities: 0,
          totalAlerts: 0,
        })
        .returning();

      const completion = runScan(scanLog.id, scanWindowDays, request.useKeywords, request.useNaics).finally(
        async () => {
          await releaseScanLock();
          scanInProgress = false;
        }
      );
      handedOff = true;
      return { started: true, scanLog, completion };
    } finally {
      if (!handedOff) {
        if (lockHeld) await releaseScanLock();
        else client.release();
      }
    }
  } finally {
    if (!handedOff) scanInProgress = false;
  }
}

async function runScan(
  scanLogId: number,
  scanWindowDays: number,
  useKeywords: boolean,
  useNaics: boolean
): Promise<void> {
  const logLines: string[] = [];

  async function appendLog(msg: string): Promise<void> {
    const line = `[${new Date().toISOString().substring(11, 19)}] ${msg}`;
    logLines.push(line);
    logger.info(msg);

    await db
      .update(scanLogsTable)
      .set({ progressLog: logLines.join("\n") })
      .where(eq(scanLogsTable.id, scanLogId));
  }

  try {
    const config = await getConfig();
    const apiKey = process.env["SAM_API_KEY"] ?? config["sam_api_key"] ?? "";
    const matchThreshold = parseFloat(config["match_threshold"] ?? "0.4");
    const configuredKeywords = normalizeKeywords(parseJsonList(config["search_keywords"]));
    const configuredNaics = normalizeNaicsCodes(parseJsonList(config["naics_codes"]));
    const searchKeywords = configuredKeywords.slice(0, MAX_SEARCH_KEYWORDS);
    const naicsCodes = configuredNaics.slice(0, MAX_NAICS_CODES);

    scanWindowDays = clampScanWindowDays(scanWindowDays);
    const now = new Date();
    const from = new Date(now.getTime() - scanWindowDays * 24 * 60 * 60 * 1000);
    const postedFrom = formatDate(from);
    const postedTo = formatDate(now);

    await appendLog(`Starting scan: window=${scanWindowDays} days, keywords=${useKeywords}, naics=${useNaics}`);
    if (useKeywords && configuredKeywords.length > searchKeywords.length) {
      await appendLog(`Only the first ${MAX_SEARCH_KEYWORDS} of ${configuredKeywords.length} keywords are searched`);
    }
    if (useNaics && configuredNaics.length > naicsCodes.length) {
      await appendLog(`Only the first ${MAX_NAICS_CODES} of ${configuredNaics.length} NAICS codes are searched`);
    }

    if (!apiKey) {
      await appendLog("ERROR: SAM_API_KEY not configured. Aborting scan.");
      await db
        .update(scanLogsTable)
        .set({ status: "failed", completedAt: new Date(), errorMessage: "SAM_API_KEY not configured" })
        .where(eq(scanLogsTable.id, scanLogId));
      return;
    }

    const watchlistEntries = await db.select().from(watchlistEntriesTable);
    await appendLog(`Loaded ${watchlistEntries.length} watchlist entries`);

    const allOpportunities = new Map<string, SamOpportunity>();
    const runKeywords = useKeywords && searchKeywords.length > 0;
    const runNaics = useNaics && naicsCodes.length > 0;
    let queriesRemaining = (runKeywords ? searchKeywords.length : 0) + (runNaics ? 1 : 0);

    // Each query gets an equal share of what is left of the per-scan budget,
    // so the total kept in memory never exceeds MAX_OPPORTUNITIES_PER_SCAN.
    async function collect(opps: SamOpportunity[]): Promise<void> {
      const share = Math.floor((MAX_OPPORTUNITIES_PER_SCAN - allOpportunities.size) / queriesRemaining);
      queriesRemaining--;
      let added = 0;
      let skipped = 0;
      for (const opp of opps) {
        if (!opp.noticeId || allOpportunities.has(opp.noticeId)) continue;
        if (added >= share) {
          skipped++;
          continue;
        }
        allOpportunities.set(opp.noticeId, opp);
        added++;
      }
      if (skipped > 0) {
        await appendLog(`  Per-scan limit of ${MAX_OPPORTUNITIES_PER_SCAN} opportunities reached; skipped ${skipped} from this query`);
      }
    }

    if (runKeywords) {
      await appendLog(`Keyword search: ${searchKeywords.length} keywords`);
      for (const keyword of searchKeywords) {
        await appendLog(`  Searching keyword: "${keyword}"`);
        const opps = await fetchSamOpportunities(
          { title: keyword, postedFrom, postedTo },
          apiKey,
          appendLog
        );
        await collect(opps);
      }
    }

    if (runNaics) {
      await appendLog(`NAICS search: codes ${naicsCodes.join(",")}`);
      const opps = await fetchSamOpportunities(
        { ncode: naicsCodes.join(","), postedFrom, postedTo },
        apiKey,
        appendLog
      );
      await collect(opps);
    }

    const totalOpportunities = allOpportunities.size;
    await appendLog(`Total unique opportunities after dedup: ${totalOpportunities}`);

    const existingNoticeIds = await db
      .select({ noticeId: alertsTable.noticeId })
      .from(alertsTable)
      .where(
        inArray(
          alertsTable.noticeId,
          Array.from(allOpportunities.keys()).filter((k) => k !== "")
        )
      );
    const existingSet = new Set(existingNoticeIds.map((r) => r.noticeId));

    await appendLog(`Running matching engine...`);
    const newAlerts: InsertAlert[] = [];

    for (const [noticeId, opp] of allOpportunities.entries()) {
      if (existingSet.has(noticeId)) continue;

      const oppText = [
        opp.title ?? "",
        opp.description ?? "",
        opp.fullParentPathName ?? "",
        opp.organizationName ?? "",
      ].join(" ");

      for (const entry of watchlistEntries) {
        const searchTerms = (entry.searchTerms as string[]) ?? [];
        const score = scoreMatch(oppText, searchTerms, searchKeywords);

        if (score >= matchThreshold) {
          newAlerts.push({
            source: "SAM.gov",
            agencyMatchId: entry.id,
            watchlistAgency: entry.agency,
            opportunityTitle: opp.title ?? "",
            solicitationNumber: opp.solicitationNumber ?? "",
            postedDate: opp.postedDate ?? "",
            responseDeadline: opp.responseDeadLine ?? "",
            url: opp.uiLink ?? `https://sam.gov/opp/${noticeId}/view`,
            matchScore: String(score.toFixed(4)),
            watchlistTcv: entry.tcv ?? "0",
            watchlistPriority: entry.priority,
            noticeId: noticeId,
            notes: "",
            timestamp: new Date(),
          });
        }
      }
    }

    await appendLog(`Found ${newAlerts.length} new matching alerts`);

    if (newAlerts.length > 0) {
      await db.insert(alertsTable).values(newAlerts);
    }

    await db
      .update(scanLogsTable)
      .set({
        status: "completed",
        completedAt: new Date(),
        totalOpportunities,
        totalAlerts: newAlerts.length,
        progressLog: [...logLines, `[${new Date().toISOString().substring(11, 19)}] Scan completed successfully`].join("\n"),
      })
      .where(eq(scanLogsTable.id, scanLogId));

    logger.info({ scanLogId, totalOpportunities, newAlerts: newAlerts.length }, "Scan completed");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await appendLog(`FATAL ERROR: ${msg}`);
    await db
      .update(scanLogsTable)
      .set({ status: "failed", completedAt: new Date(), errorMessage: msg })
      .where(eq(scanLogsTable.id, scanLogId));
    logger.error({ err, scanLogId }, "Scan failed");
  }
}
