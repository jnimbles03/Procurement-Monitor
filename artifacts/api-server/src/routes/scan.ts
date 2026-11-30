import { Router, Request, Response } from "express";
import { db } from "@workspace/db";
import { scanLogsTable } from "@workspace/db";
import { eq, desc, getTableColumns, sql } from "drizzle-orm";
import { runScan } from "../services/samScanner";
import { parsePageLimit } from "../lib/pagination";

const router = Router();

const SCAN_HISTORY_DEFAULT_LIMIT = 20;
const SCAN_HISTORY_MAX_LIMIT = 100;
const SCAN_HISTORY_TEXT_MAX_CHARS = 2048;

router.post("/scan", async (req: Request, res: Response): Promise<void> => {
  try {
    const { scanWindowDays = 30, useKeywords = true, useNaics = true } = req.body;

    const [scanLog] = await db
      .insert(scanLogsTable)
      .values({
        scanWindowDays: Number(scanWindowDays),
        status: "running",
        progressLog: `[${new Date().toISOString().substring(11, 19)}] Scan initiated...`,
        totalOpportunities: 0,
        totalAlerts: 0,
      })
      .returning();

    runScan(scanLog.id, Number(scanWindowDays), Boolean(useKeywords), Boolean(useNaics)).catch((err) => {
      req.log.error({ err, scanLogId: scanLog.id }, "Background scan failed unexpectedly");
    });

    res.json(scanLog);
  } catch (err) {
    req.log.error({ err }, "Failed to trigger scan");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/scan", async (req: Request, res: Response): Promise<void> => {
  try {
    const limit = parsePageLimit(req.query.limit, SCAN_HISTORY_DEFAULT_LIMIT, SCAN_HISTORY_MAX_LIMIT);
    if (limit === null) {
      res.status(400).json({ error: `limit must be an integer between 1 and ${SCAN_HISTORY_MAX_LIMIT}` });
      return;
    }
    // Full progress text is only served by GET /scan/:id; truncate in SQL so
    // large logs never reach this process when listing.
    const logs = await db
      .select({
        ...getTableColumns(scanLogsTable),
        progressLog: sql<string>`right(${scanLogsTable.progressLog}, ${SCAN_HISTORY_TEXT_MAX_CHARS})`,
        errorMessage: sql<string | null>`left(${scanLogsTable.errorMessage}, ${SCAN_HISTORY_TEXT_MAX_CHARS})`,
      })
      .from(scanLogsTable)
      .orderBy(desc(scanLogsTable.startedAt))
      .limit(limit);
    res.json(logs);
  } catch (err) {
    req.log.error({ err }, "Failed to list scan logs");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/scan/:id", async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(String(req.params.id), 10);
    const [log] = await db.select().from(scanLogsTable).where(eq(scanLogsTable.id, id));
    if (!log) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(log);
  } catch (err) {
    req.log.error({ err }, "Failed to get scan log");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
