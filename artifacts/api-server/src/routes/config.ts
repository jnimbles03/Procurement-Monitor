import { Router, Request, Response } from "express";
import { db } from "@workspace/db";
import { configTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { initScheduler } from "../services/scheduler";
import { isTextList, parseStoredTextList } from "../lib/textList";

const router = Router();

const DEFAULT_KEYWORDS = [
  "electronic signature",
  "esignature",
  "e-signature",
  "digital signature",
  "contract lifecycle management",
  "contract management",
  "CLM",
  "document management",
  "DocuSign",
  "Adobe Sign",
];

const DEFAULT_NAICS = ["541511", "541512", "511210", "518210", "541519"];

const LIST_FIELDS = ["searchKeywords", "naicsCodes", "emailRecipients"] as const;

async function getConfigMap(): Promise<Record<string, string>> {
  const rows = await db.select().from(configTable);
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return map;
}

async function setConfig(key: string, value: string): Promise<void> {
  await db
    .insert(configTable)
    .values({ key, value })
    .onConflictDoUpdate({ target: configTable.key, set: { value, updatedAt: new Date() } });
}

function toConfigResponse(config: Record<string, string>) {
  return {
    samApiKeyConfigured: !!(process.env["SAM_API_KEY"] || config["sam_api_key"]),
    scanWindowDays: parseInt(config["scan_window_days"] ?? "30", 10),
    matchThreshold: parseFloat(config["match_threshold"] ?? "0.4"),
    searchKeywords: parseStoredTextList(config["search_keywords"], DEFAULT_KEYWORDS) ?? [],
    naicsCodes: parseStoredTextList(config["naics_codes"], DEFAULT_NAICS) ?? [],
    scheduleEnabled: config["schedule_enabled"] === "true",
    scheduleTime: config["schedule_time"] ?? "07:00",
    emailEnabled: config["email_enabled"] === "true",
    emailSmtpServer: config["email_smtp_server"] ?? "smtp.gmail.com",
    emailSmtpPort: parseInt(config["email_smtp_port"] ?? "587", 10),
    emailSenderEmail: config["email_sender_email"] ?? "",
    emailRecipients: parseStoredTextList(config["email_recipients"], []) ?? [],
  };
}

router.get("/config", async (req: Request, res: Response): Promise<void> => {
  try {
    const config = await getConfigMap();
    res.json(toConfigResponse(config));
  } catch (err) {
    req.log.error({ err }, "Failed to get config");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/config", async (req: Request, res: Response): Promise<void> => {
  try {
    const body: unknown = req.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      res.status(400).json({ error: "Request body must be a JSON object" });
      return;
    }
    const fields = body as Record<string, unknown>;

    for (const field of LIST_FIELDS) {
      const value = fields[field];
      if (value !== undefined && value !== null && !isTextList(value)) {
        res.status(400).json({ error: `${field} must be a list of non-empty text` });
        return;
      }
    }

    const searchKeywords = (fields.searchKeywords as string[] | null | undefined) ?? DEFAULT_KEYWORDS;
    const naicsCodes = (fields.naicsCodes as string[] | null | undefined) ?? DEFAULT_NAICS;
    const emailRecipients = (fields.emailRecipients as string[] | null | undefined) ?? [];

    await Promise.all([
      setConfig("scan_window_days", String(fields.scanWindowDays ?? 30)),
      setConfig("match_threshold", String(fields.matchThreshold ?? 0.4)),
      setConfig("search_keywords", JSON.stringify(searchKeywords)),
      setConfig("naics_codes", JSON.stringify(naicsCodes)),
      setConfig("schedule_enabled", String(fields.scheduleEnabled ?? false)),
      setConfig("schedule_time", (fields.scheduleTime as string | undefined) ?? "07:00"),
      setConfig("email_enabled", String(fields.emailEnabled ?? false)),
      setConfig("email_smtp_server", (fields.emailSmtpServer as string | undefined) ?? "smtp.gmail.com"),
      setConfig("email_smtp_port", String(fields.emailSmtpPort ?? 587)),
      setConfig("email_sender_email", (fields.emailSenderEmail as string | undefined) ?? ""),
      setConfig("email_recipients", JSON.stringify(emailRecipients)),
    ]);

    initScheduler().catch((schedErr) => {
      req.log.error({ err: schedErr }, "Failed to reinitialize scheduler after config update");
    });

    const configMap = await getConfigMap();
    res.json(toConfigResponse(configMap));
  } catch (err) {
    req.log.error({ err }, "Failed to update config");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
