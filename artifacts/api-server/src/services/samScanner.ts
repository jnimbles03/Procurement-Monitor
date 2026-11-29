import axios from "axios";
import { db, pool } from "@workspace/db";
import {
  watchlistEntriesTable,
  alertsTable,
  scanLogsTable,
  configTable,
  type WatchlistEntry,
  type InsertAlert,
  type ScanLog,
} from "@workspace/db";
import { eq, and, inArray, desc } from "drizzle-orm";
import { logger } from "../lib/logger";

const SAM_API_BASE = "https://api.sam.gov/opportunities/v2/search";
const SAM_PAGE_SIZE = 1000;

export const MAX_SEARCH_KEYWORDS = 20;
export const MAX_SCAN_WINDOW_DAYS = 90;
export const MAX_OPPORTUNITIES = 2000;

export function isValidScanWindowDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_SCAN_WINDOW_DAYS;
}

function clampScanWindowDays(value: number): number {
  if (!Number.isFinite(value)) return 30;
  return Math.min(MAX_SCAN_WINDOW_DAYS, Math.max(1, Math.floor(value)));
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

async function fetchSamOpportunities(
  params: Record<string, string>,
  apiKey: string,
  appendLog: (msg: string) => Promise<void>,
  maxResults: number
): Promise<SamOpportunity[]> {
  const results: SamOpportunity[] = [];
  let offset = 0;
  let rateLimitRetries = 0;

  while (results.length < maxResults) {
    const limit = Math.min(SAM_PAGE_SIZE, maxResults - results.length);
    const queryParams = {
      ...params,
      api_key: apiKey,
      limit: String(limit),
      offset: String(offset),
    };

    try {
      await appendLog(`  Fetching offset=${offset}...`);
      const resp = await axios.get<SamApiResponse>(SAM_API_BASE, {
        params: queryParams,
        timeout: 30000,
      });

      const data = resp.data;
      const opps = (data.opportunitiesData ?? []).slice(0, limit);
      results.push(...opps);
      await appendLog(`  Got ${opps.length} opportunities (total so far: ${results.length})`);
      rateLimitRetries = 0; // reset on success

      if (opps.length < limit) break;
      offset += limit;
    } catch (err: unknown) {
      if (axios.isAxiosError(err) && err.response?.status === 429) {
        rateLimitRetries++;
        if (rateLimitRetries > MAX_RATE_LIMIT_RETRIES) {
          await appendLog(`  Rate limited (429) — exceeded ${MAX_RATE_LIMIT_RETRIES} retries. Skipping this query.`);
          break;
        }
        await appendLog(`  Rate limited (429). Waiting 60s... (retry ${rateLimitRetries}/${MAX_RATE_LIMIT_RETRIES})`);
        await new Promise((resolve) => setTimeout(resolve, 60000));
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      await appendLog(`  Error fetching SAM.gov: ${msg}`);
      break;
    }
  }

  return results;
}

function parseStringList(raw: string | undefined): string[] {
  const parsed: unknown = JSON.parse(raw ?? "[]");
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

async function runScan(
  scanLogId: number,
  requestedWindowDays: number,
  useKeywords: boolean,
  useNaics: boolean
): Promise<void> {
  const scanWindowDays = clampScanWindowDays(requestedWindowDays);
  const config = await getConfig();
  const apiKey = process.env["SAM_API_KEY"] ?? config["sam_api_key"] ?? "";
  const matchThreshold = parseFloat(config["match_threshold"] ?? "0.4");
  const storedKeywords = parseStringList(config["search_keywords"]);
  const searchKeywords = storedKeywords.slice(0, MAX_SEARCH_KEYWORDS);
  const naicsCodes = parseStringList(config["naics_codes"]);

  const now = new Date();
  const from = new Date(now.getTime() - scanWindowDays * 24 * 60 * 60 * 1000);
  const postedFrom = formatDate(from);
  const postedTo = formatDate(now);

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
    await appendLog(`Starting scan: window=${scanWindowDays} days, keywords=${useKeywords}, naics=${useNaics}`);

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

    const remainingBudget = () => MAX_OPPORTUNITIES - allOpportunities.size;
    let budgetLogged = false;
    const budgetExhausted = async (): Promise<boolean> => {
      if (remainingBudget() > 0) return false;
      if (!budgetLogged) {
        budgetLogged = true;
        await appendLog(`Reached the ${MAX_OPPORTUNITIES}-opportunity limit; skipping remaining searches`);
      }
      return true;
    };

    if (useKeywords && searchKeywords.length > 0) {
      if (storedKeywords.length > searchKeywords.length) {
        await appendLog(
          `Keyword list has ${storedKeywords.length} entries; only the first ${MAX_SEARCH_KEYWORDS} are searched`
        );
      }
      await appendLog(`Keyword search: ${searchKeywords.length} keywords`);
      for (const keyword of searchKeywords) {
        if (await budgetExhausted()) break;
        await appendLog(`  Searching keyword: "${keyword}"`);
        const opps = await fetchSamOpportunities(
          { title: keyword, postedFrom, postedTo },
          apiKey,
          appendLog,
          remainingBudget()
        );
        for (const opp of opps) {
          if (opp.noticeId) allOpportunities.set(opp.noticeId, opp);
        }
      }
    }

    if (useNaics && naicsCodes.length > 0 && !(await budgetExhausted())) {
      await appendLog(`NAICS search: codes ${naicsCodes.join(",")}`);
      const opps = await fetchSamOpportunities(
        { ncode: naicsCodes.join(","), postedFrom, postedTo },
        apiKey,
        appendLog,
        remainingBudget()
      );
      for (const opp of opps) {
        if (opp.noticeId) allOpportunities.set(opp.noticeId, opp);
      }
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

async function insertScanLog(scanWindowDays: number, initialMessage: string): Promise<ScanLog> {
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
  return scanLog;
}

// Session-level Postgres advisory lock shared by every API instance. It is held
// on a dedicated connection for the whole scan, so Postgres drops it if the
// process or connection dies and a crash cannot leave a stale lock behind.
const SCAN_ADVISORY_LOCK_KEY = "4120356891";

async function connectLockClient() {
  return pool.connect();
}

type LockClient = Awaited<ReturnType<typeof connectLockClient>>;

type ScanClaim =
  | { claimed: true; lockClient: LockClient; scanLog: ScanLog }
  | { claimed: false; runningScanId: number | null };

async function findRunningScanId(): Promise<number | null> {
  const [running] = await db
    .select({ id: scanLogsTable.id })
    .from(scanLogsTable)
    .where(eq(scanLogsTable.status, "running"))
    .orderBy(desc(scanLogsTable.id))
    .limit(1);
  return running?.id ?? null;
}

async function releaseScanLock(client: LockClient, locked: boolean): Promise<void> {
  if (!locked) {
    client.release();
    return;
  }
  try {
    await client.query("SELECT pg_advisory_unlock($1::bigint)", [SCAN_ADVISORY_LOCK_KEY]);
    client.release();
  } catch (err) {
    logger.error({ err }, "Failed to release scan lock; closing its connection");
    client.release(true);
  }
}

async function claimScan(scanWindowDays: number, initialMessage: string): Promise<ScanClaim> {
  const client = await connectLockClient();
  client.on("error", (err) => {
    logger.error({ err }, "Scan lock connection error");
  });

  let locked = false;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1::bigint) AS locked",
      [SCAN_ADVISORY_LOCK_KEY]
    );
    locked = rows[0]?.locked === true;
    if (!locked) {
      client.release();
      return { claimed: false, runningScanId: await findRunningScanId().catch(() => null) };
    }
    const scanLog = await insertScanLog(scanWindowDays, initialMessage);
    return { claimed: true, lockClient: client, scanLog };
  } catch (err) {
    if (locked) {
      await releaseScanLock(client, locked);
    } else {
      client.release(true);
    }
    throw err;
  }
}

// Claimed synchronously (no await between the check and the assignment), so
// overlapping callers in this process cannot both start a scan. Cleared only
// by the owning call once its scan settles or its claim fails.
let activeScan: Promise<ScanClaim> | null = null;

export type StartScanResult =
  | { started: true; scanLog: ScanLog; done: Promise<void> }
  | { started: false; runningScanId: number | null };

/**
 * The only way to start a SAM.gov scan. When another scan is already running,
 * in this process or another instance, nothing is written and the running
 * scan's id is reported instead.
 */
export async function startScan(options: {
  scanWindowDays: number;
  useKeywords: boolean;
  useNaics: boolean;
  initialMessage: string;
}): Promise<StartScanResult> {
  if (activeScan) {
    const running = await activeScan.catch(() => null);
    const runningScanId = running ? (running.claimed ? running.scanLog.id : running.runningScanId) : null;
    return { started: false, runningScanId };
  }

  const scanWindowDays = clampScanWindowDays(options.scanWindowDays);
  const pending = claimScan(scanWindowDays, options.initialMessage);
  activeScan = pending;

  let claim: ScanClaim;
  try {
    claim = await pending;
  } catch (err) {
    activeScan = null;
    throw err;
  }

  if (!claim.claimed) {
    activeScan = null;
    return { started: false, runningScanId: claim.runningScanId };
  }

  const { lockClient, scanLog } = claim;
  const done = runScan(scanLog.id, scanWindowDays, options.useKeywords, options.useNaics).finally(async () => {
    await releaseScanLock(lockClient, true);
    activeScan = null;
  });
  return { started: true, scanLog, done };
}
