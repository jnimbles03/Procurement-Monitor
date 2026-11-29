import { Router, Request, Response } from "express";
import { db } from "@workspace/db";
import { scanLogsTable } from "@workspace/db";
import { eq, desc } from "drizzle-orm";
import { startScan, isValidScanWindowDays, MAX_SCAN_WINDOW_DAYS } from "../services/samScanner";

const router = Router();

router.post("/scan", async (req: Request, res: Response): Promise<void> => {
  try {
    const { scanWindowDays = 30, useKeywords = true, useNaics = true } = req.body ?? {};

    const windowDays = Number(scanWindowDays);
    if (!isValidScanWindowDays(windowDays)) {
      res.status(400).json({ error: `scanWindowDays must be a whole number from 1 to ${MAX_SCAN_WINDOW_DAYS}` });
      return;
    }

    const started = await startScan({
      scanWindowDays: windowDays,
      useKeywords: Boolean(useKeywords),
      useNaics: Boolean(useNaics),
      initialMessage: "Scan initiated...",
    });
    if (!started.started) {
      res.status(409).json({
        error: "A scan is already running. Wait for it to finish before starting another.",
        runningScanId: started.runningScanId,
      });
      return;
    }

    const { scanLog, done } = started;
    done.catch((err) => {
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
    const limit = parseInt(String(req.query.limit ?? "20"), 10);
    const logs = await db
      .select()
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
