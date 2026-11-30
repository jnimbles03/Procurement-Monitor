/**
 * Spec for the scan-history page-size denial of service.
 *
 * These tests fail while a signed-in caller can ask for an unlimited history
 * page and receive every stored progress log and error text in one response.
 * They pass once the list endpoint caps its page size and stops returning
 * unbounded row text. GET /scan/:id is the single-scan read and is not covered.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL must point at a PostgreSQL database the test can create tables in");
}
process.env.SESSION_SECRET ??= "placeholder-session-secret";
process.env.SAM_API_KEY ??= "placeholder-not-a-real-key";
process.env.LOG_LEVEL = "fatal";

const SAM_PAGE_SIZE = 1000;
const OVERSIZED_PAGES = 70;
const QUICK_SCANS = 101;
const OVERSIZED_SCANS = 2;
const MAX_PAGE_SIZE = 100;
const MAX_LIST_TEXT = 4096;

type HistoryRow = {
  id?: number;
  status?: string;
  progressLog?: string;
  errorMessage?: string | null;
};

let server: Server;
let baseUrl = "";
let cookie = "";
let samCalls = 0;

function challengeAnswerFromSource(): string {
  const source = readFileSync(fileURLToPath(new URL("./routes/auth.ts", import.meta.url)), "utf8");
  const match = source.match(/answer:\s*"([^"]*)"/);
  if (!match?.[1]) throw new Error("Could not read the login challenge from routes/auth.ts");
  return match[1];
}

function storeCookies(response: Response): void {
  const jar = new Map<string, string>();
  for (const part of cookie.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const name = trimmed.split("=")[0];
    if (name) jar.set(name, trimmed);
  }
  for (const header of response.headers.getSetCookie?.() ?? []) {
    const pair = header.split(";")[0]?.trim();
    const name = pair?.split("=")[0];
    if (pair && name) jar.set(name, pair);
  }
  cookie = [...jar.values()].join("; ");
}

async function request(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  storeCookies(response);
  return { status: response.status, text: await response.text() };
}

function listProblems(status: number, text: string): string[] {
  if (status === 400) return [];
  if (status !== 200) return [`HTTP ${status}`];
  const rows = JSON.parse(text) as HistoryRow[];
  const problems: string[] = [];
  if (rows.length > MAX_PAGE_SIZE) problems.push(`returned ${rows.length} rows`);
  const longest = rows.reduce((max, row) => {
    const progress = row.progressLog?.length ?? 0;
    const errorText = row.errorMessage?.length ?? 0;
    return Math.max(max, progress, errorText);
  }, 0);
  if (longest > MAX_LIST_TEXT) problems.push(`row text length ${longest}`);
  return problems;
}

before(async () => {
  const axios = (await import("axios")).default;
  axios.defaults.adapter = async (config) => {
    samCalls += 1;
    const offset = Number(config.params?.offset ?? 0);
    const page = Math.floor(offset / SAM_PAGE_SIZE);
    const count = page < OVERSIZED_PAGES ? SAM_PAGE_SIZE : 1;
    const opportunitiesData = Array.from({ length: count }, (_, index) => ({
      noticeId: `n-${offset}-${index}`,
      title: "notice",
    }));
    return {
      data: { opportunitiesData, totalRecords: count },
      status: 200,
      statusText: "OK",
      headers: {},
      config,
    };
  };

  const { default: app } = await import("./app.ts");
  const { pool } = await import("@workspace/db");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS watchlist_entries (
      id serial PRIMARY KEY,
      agency text NOT NULL,
      search_terms jsonb NOT NULL DEFAULT '[]'::jsonb,
      state text NOT NULL DEFAULT '',
      tcv numeric(14, 2) NOT NULL DEFAULT 0,
      reason text NOT NULL DEFAULT '',
      competitor text NOT NULL DEFAULT '',
      rebid_window_start date,
      rebid_window_end date,
      priority text NOT NULL DEFAULT 'WATCH',
      notes text NOT NULL DEFAULT '',
      usa_spending_award_id text,
      usa_spending_recipient text,
      usa_spending_description text,
      usa_spending_contract_end text,
      usa_spending_potential_end text,
      usa_spending_amount text,
      usa_spending_looked_up_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS alerts (
      id serial PRIMARY KEY,
      timestamp timestamptz NOT NULL DEFAULT now(),
      source text NOT NULL DEFAULT 'SAM.gov',
      agency_match_id integer REFERENCES watchlist_entries(id) ON DELETE SET NULL,
      opportunity_title text NOT NULL,
      solicitation_number text NOT NULL DEFAULT '',
      posted_date text NOT NULL DEFAULT '',
      response_deadline text NOT NULL DEFAULT '',
      url text NOT NULL DEFAULT '',
      match_score numeric(5, 4) NOT NULL DEFAULT 0,
      watchlist_tcv numeric(14, 2) NOT NULL DEFAULT 0,
      watchlist_priority text NOT NULL DEFAULT 'WATCH',
      watchlist_agency text NOT NULL DEFAULT '',
      notice_id text NOT NULL DEFAULT '',
      notes text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS scan_logs (
      id serial PRIMARY KEY,
      started_at timestamptz NOT NULL DEFAULT now(),
      completed_at timestamptz,
      scan_window_days integer NOT NULL DEFAULT 30,
      total_opportunities integer NOT NULL DEFAULT 0,
      total_alerts integer NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'running',
      progress_log text NOT NULL DEFAULT '',
      error_message text
    );
    CREATE TABLE IF NOT EXISTS config (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      value text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  await pool.query("TRUNCATE scan_logs RESTART IDENTITY");

  server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const login = await request("POST", "/api/auth/login", { email: "analyst@docusign.com" });
  assert.equal(login.status, 200, login.text);
  const challenge = await request("POST", "/api/auth/challenge", { answer: challengeAnswerFromSource() });
  assert.equal(challenge.status, 200, challenge.text);

  const configured = await request("PUT", "/api/config", {
    searchKeywords: ["signature"],
    naicsCodes: [],
    scheduleEnabled: false,
  });
  assert.equal(configured.status, 200, configured.text.slice(0, 200));
});

after(async () => {
  if (server) {
    server.close();
    await once(server, "close");
  }
  const { pool } = await import("@workspace/db");
  await pool.end();
});

async function waitForScans(expected: number): Promise<void> {
  const { db, scanLogsTable } = await import("@workspace/db");
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const rows = await db
      .select({ id: scanLogsTable.id, status: scanLogsTable.status })
      .from(scanLogsTable);
    if (rows.length >= expected && rows.every((row) => row.status !== "running")) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${expected} scans to finish`);
}

test("scan history rejects an uncapped page and omits unbounded row text", { timeout: 120_000 }, async () => {
  const anonymous = await fetch(`${baseUrl}/api/scan?limit=1000000000`);
  assert.equal(anonymous.status, 401);
  await anonymous.body?.cancel();

  for (let index = 0; index < QUICK_SCANS; index += 1) {
    const started = await request("POST", "/api/scan", {
      scanWindowDays: 1,
      useKeywords: false,
      useNaics: false,
    });
    assert.equal(started.status, 200, started.text.slice(0, 200));
  }
  await waitForScans(QUICK_SCANS);

  for (let index = 0; index < OVERSIZED_SCANS; index += 1) {
    const started = await request("POST", "/api/scan", {
      scanWindowDays: 30,
      useKeywords: true,
      useNaics: false,
    });
    assert.equal(started.status, 200, started.text.slice(0, 200));
    await waitForScans(QUICK_SCANS + index + 1);
  }

  const { db } = await import("@workspace/db");
  const stored = await db.execute<{ status: string; progress_bytes: number; error_bytes: number }>(sql`
    SELECT status,
           length(progress_log) AS progress_bytes,
           coalesce(length(error_message), 0) AS error_bytes
    FROM scan_logs
    ORDER BY id DESC
    LIMIT 5
  `);
  const oversizedStored = stored.rows.filter((row) => Number(row.progress_bytes) > 1_000_000 || Number(row.error_bytes) > 1_000_000);
  assert.ok(samCalls >= OVERSIZED_SCANS * OVERSIZED_PAGES, `scanner made only ${samCalls} upstream calls`);
  assert.ok(oversizedStored.length >= OVERSIZED_SCANS, `scans did not persist oversized history text: ${JSON.stringify(stored.rows)}`);

  const failures: string[] = [];
  for (const path of ["/api/scan", "/api/scan?limit=1", "/api/scan?limit=20"]) {
    const listed = await request("GET", path);
    const problems = listed.status === 200 ? listProblems(listed.status, listed.text) : [`HTTP ${listed.status}`];
    if (problems.length > 0) failures.push(`${path}: ${problems.join(", ")}`);
  }
  for (const path of ["/api/scan?limit=1000000000", "/api/scan?limit=-1", "/api/scan?limit=not-a-number"]) {
    const listed = await request("GET", path);
    const problems = listProblems(listed.status, listed.text);
    if (problems.length > 0) failures.push(`${path}: ${problems.join(", ")}`);
  }
  assert.deepEqual(failures, []);
});
