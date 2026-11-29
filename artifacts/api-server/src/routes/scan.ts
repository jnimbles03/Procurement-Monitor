import { Router, Request, Response } from "express";
import { db } from "@workspace/db";
import { scanLogsTable } from "@workspace/db";
import { eq, desc } from "drizzle-orm";
import {
  DEFAULT_SCAN_WINDOW_DAYS,
  MAX_SCAN_WINDOW_DAYS,
  MIN_SCAN_INTERVAL_MS,
  isValidScanWindowDays,
  startScan,
} from "../services/samScanner";

const router = Router();

router.post("/scan", async (req: Request, res: Response): Promise<void> => {
  try {
    const { scanWindowDays = DEFAULT_SCAN_WINDOW_DAYS, useKeywords = true, useNaics = true } = req.body ?? {};

    const windowDays = Number(scanWindowDays);
    if (!isValidScanWindowDays(windowDays)) {
      res.status(400).json({ error: `scanWindowDays must be an integer between 1 and ${MAX_SCAN_WINDOW_DAYS}` });
      return;
    }

    const result = await startScan(
      { scanWindowDays: windowDays, useKeywords: Boolean(useKeywords), useNaics: Boolean(useNaics) },
      "Scan initiated..."
    );

    if (!result.started) {
      if (result.reason === "in_progress") {
        res.status(409).json({ error: "A scan is already running" });
      } else {
        res.setHeader("Retry-After", String(Math.ceil(MIN_SCAN_INTERVAL_MS / 1000)));
        res.status(429).json({ error: "A scan was started too recently; try again shortly" });
      }
      return;
    }

    const { scanLog, completion } = result;
    completion.catch((err) => {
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
