import "./env.ts";

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { after, before, beforeEach, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import * as cron from "node-cron";
import { configTable, db, pool, scanLogsTable } from "@workspace/db";
import { ALLOWED_DOMAIN } from "../src/lib/auth.ts";
import { initScheduler, stopScheduler } from "../src/services/scheduler.ts";
import app from "../src/app.ts";

/**
 * Bounds the running product must enforce. Defaults in the config route are
 * 10 keywords and a 30-day window; SAM.gov pages are fetched 1000 at a time.
 */
const MAX_SEARCH_KEYWORDS = 20;
const MAX_SCAN_WINDOW_DAYS = 90;
const MAX_OPPORTUNITIES = 2000;
const BUILTIN_KEYWORD_COUNT = 10;

const SAM_HOST = "api.sam.gov";
const SAM_PATH = "/opportunities/v2/search";

interface SamCall {
  path: string;
  offset: number;
  limit: number;
  title?: string;
  postedFrom?: string;
  postedTo?: string;
  ncode?: string;
}

type PageBuilder = (call: SamCall) => { opportunitiesData: Array<Record<string, string>> };

const samCalls: SamCall[] = [];
let pageBuilder: PageBuilder = () => ({ opportunitiesData: [] });
let hold: Promise<void> | null = null;
let releaseHold: (() => void) | null = null;

const originalHttpsRequest = https.request;

function installSamStub(): void {
  https.request = function samStub(options: https.RequestOptions, callback?: (res: http.IncomingMessage) => void) {
    const hostname = options.hostname ?? options.host;
    if (hostname !== SAM_HOST) {
      return originalHttpsRequest.call(https, options, callback);
    }

    const path = String(options.path ?? "");
    const params = new URLSearchParams(path.includes("?") ? path.slice(path.indexOf("?") + 1) : "");
    const call: SamCall = {
      path,
      offset: Number(params.get("offset") ?? "0"),
      limit: Number(params.get("limit") ?? "0"),
      title: params.get("title") ?? undefined,
      postedFrom: params.get("postedFrom") ?? undefined,
      postedTo: params.get("postedTo") ?? undefined,
      ncode: params.get("ncode") ?? undefined,
    };
    assert.ok(params.get("api_key"), "SAM.gov request is missing api_key");
    samCalls.push(call);

    const req = new EventEmitter() as EventEmitter & {
      destroyed: boolean;
      end: (...args: unknown[]) => unknown;
      write: (...args: unknown[]) => boolean;
      destroy: (error?: Error) => unknown;
      abort: () => void;
      setTimeout: () => unknown;
      setHeader: () => void;
      getHeader: () => undefined;
      removeHeader: () => void;
    };
    req.destroyed = false;
    req.write = () => true;
    req.destroy = () => {
      req.destroyed = true;
      return req;
    };
    req.abort = () => {
      req.destroy();
    };
    req.setTimeout = () => req;
    req.setHeader = () => undefined;
    req.getHeader = () => undefined;
    req.removeHeader = () => undefined;
    req.end = () => {
      void (async () => {
        if (hold) await hold;
        if (req.destroyed || !callback) return;
        const payload = JSON.stringify(pageBuilder(call));
        const res = Readable.from([Buffer.from(payload)]) as Readable & http.IncomingMessage;
        res.statusCode = 200;
        res.statusMessage = "OK";
        res.headers = {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        };
        callback(res);
      })();
      return req;
    };
    return req as unknown as http.ClientRequest;
  } as typeof https.request;
}

function holdSamResponses(): void {
  hold = new Promise((resolve) => {
    releaseHold = resolve;
  });
}

function releaseSamResponses(): void {
  const release = releaseHold;
  hold = null;
  releaseHold = null;
  release?.();
}

function oneOpportunity(call: SamCall): { opportunitiesData: Array<Record<string, string>> } {
  return {
    opportunitiesData: [
      {
        noticeId: `notice-${call.title ?? call.ncode ?? "none"}-${call.offset}`,
        title: "office supplies",
        description: "paper",
      },
    ],
  };
}

function pagedOpportunities(call: SamCall): { opportunitiesData: Array<Record<string, string>> } {
  if (call.offset >= MAX_OPPORTUNITIES || call.offset + call.limit > MAX_OPPORTUNITIES) {
    return { opportunitiesData: [] };
  }
  const opportunitiesData = [];
  const count = call.limit > 0 ? call.limit : 1;
  for (let i = 0; i < count; i += 1) {
    const n = call.offset + i;
    opportunitiesData.push({
      noticeId: `page-${n}`,
      title: "office supplies",
      description: "paper",
    });
  }
  return { opportunitiesData };
}

function challengeAnswer(): string {
  const source = readFileSync(new URL("../src/routes/auth.ts", import.meta.url), "utf8");
  const match = source.match(/answer:\s*"([^"]*)"/);
  if (!match?.[1]) {
    throw new Error("Could not read the login challenge answer from the auth route");
  }
  return match[1];
}

let baseUrl = "";
let server: http.Server;
let cookie = "";

function storeCookies(jar: Map<string, string>, response: Response): void {
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(";", 1)[0] ?? "";
    const idx = pair.indexOf("=");
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}

async function login(): Promise<string> {
  const jar = new Map<string, string>();
  const email = `analyst@${ALLOWED_DOMAIN}`;
  const started = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  storeCookies(jar, started);
  assert.equal(started.status, 200, `login did not start: ${started.status}`);

  const finished = await fetch(`${baseUrl}/api/auth/challenge`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: cookieHeader(jar) },
    body: JSON.stringify({ answer: challengeAnswer() }),
  });
  storeCookies(jar, finished);
  assert.equal(finished.status, 200, `challenge was rejected: ${finished.status}`);
  return cookieHeader(jar);
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
}

async function api(path: string, init: RequestInit = {}, authenticated = true): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type") && init.body) headers.set("content-type", "application/json");
  if (authenticated) headers.set("cookie", cookie);
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

function configBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    samApiKeyConfigured: false,
    scanWindowDays: 30,
    matchThreshold: 0.4,
    searchKeywords: ["alpha"],
    naicsCodes: [],
    scheduleEnabled: false,
    scheduleTime: "07:00",
    emailEnabled: false,
    emailSmtpServer: "smtp.example.test",
    emailSmtpPort: 587,
    emailSenderEmail: "",
    emailRecipients: [],
    ...overrides,
  };
}

async function upsertConfig(key: string, value: string): Promise<void> {
  await db
    .insert(configTable)
    .values({ key, value })
    .onConflictDoUpdate({ target: configTable.key, set: { value, updatedAt: new Date() } });
}

async function readConfig(key: string): Promise<string | undefined> {
  const rows = await db.select().from(configTable).where(eq(configTable.key, key));
  return rows[0]?.value;
}

async function scanInsertCount(): Promise<number> {
  const result = await pool.query("select count(*)::int as n from scan_log_audit where action = 'INSERT'");
  return Number(result.rows[0]?.n ?? 0);
}

async function scanRows() {
  return db.select().from(scanLogsTable);
}

function titleCount(calls: SamCall[] = samCalls): number {
  return new Set(calls.filter((call) => call.title).map((call) => call.title)).size;
}

function windowDays(call: SamCall): number {
  assert.ok(call.postedFrom && call.postedTo, `SAM.gov call is missing a posted range: ${call.path}`);
  const [fromMonth, fromDay, fromYear] = call.postedFrom.split("/").map(Number);
  const [toMonth, toDay, toYear] = call.postedTo.split("/").map(Number);
  const from = Date.UTC(fromYear, (fromMonth ?? 1) - 1, fromDay);
  const to = Date.UTC(toYear, (toMonth ?? 1) - 1, toDay);
  return Math.round((to - from) / 86_400_000);
}

function assertWithinWindow(calls: SamCall[]): void {
  for (const call of calls) {
    const days = windowDays(call);
    assert.ok(
      days <= MAX_SCAN_WINDOW_DAYS,
      `SAM.gov posted range is ${days} days (maximum ${MAX_SCAN_WINDOW_DAYS})`,
    );
  }
}

function assertPageBounds(calls: SamCall[]): void {
  for (const call of calls) {
    assert.ok(call.limit > 0, "SAM.gov page limit was not set");
    assert.ok(
      call.offset + call.limit <= MAX_OPPORTUNITIES,
      `SAM.gov page offset ${call.offset} + limit ${call.limit} exceeds ${MAX_OPPORTUNITIES}`,
    );
  }
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await delay(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForScansToSettle(): Promise<void> {
  await waitFor(async () => {
    const rows = await scanRows();
    return rows.length === 0 || rows.every((row) => row.status !== "running");
  }, 8000, "scans to leave the running state");
}

function keywords(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `keyword-${index}`);
}

async function postScan(body: Record<string, unknown>, authenticated = true): Promise<Response> {
  return api(
    "/api/scan",
    { method: "POST", body: JSON.stringify(body) },
    authenticated,
  );
}

let gatesOn = false;
const originalPoolQuery = pool.query.bind(pool);

function queryText(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg && typeof arg === "object" && "text" in arg && typeof arg.text === "string") return arg.text;
  return "";
}

function gateKind(text: string): "select" | "insert" | null {
  const sql = text.toLowerCase();
  if (!sql.includes("scan_logs")) return null;
  if (sql.includes("insert")) return "insert";
  if (sql.includes("select")) return "select";
  return null;
}

const gateWaiters = new Map<string, Array<() => void>>();

function waitForTwin(kind: string): Promise<void> {
  return new Promise((resolve) => {
    const waiting = gateWaiters.get(kind) ?? [];
    waiting.push(resolve);
    gateWaiters.set(kind, waiting);
    if (waiting.length >= 2) {
      gateWaiters.set(kind, []);
      for (const release of waiting) release();
      return;
    }
    setTimeout(() => {
      const current = gateWaiters.get(kind) ?? [];
      const index = current.indexOf(resolve);
      if (index >= 0) {
        current.splice(index, 1);
        resolve();
      }
    }, 1500);
  });
}

function installQueryGate(): void {
  pool.query = ((...args: unknown[]) => {
    const kind = gatesOn ? gateKind(queryText(args[0])) : null;
    const run = () => originalPoolQuery(...(args as Parameters<typeof originalPoolQuery>));
    if (!kind) return run();
    return waitForTwin(kind).then(run);
  }) as typeof pool.query;
}

async function clearScheduler(): Promise<void> {
  stopScheduler();
  for (const task of [...cron.getTasks().values()]) task.destroy();
}

async function armScheduler(): Promise<{ execute: () => Promise<unknown> }> {
  await clearScheduler();
  await initScheduler();
  const tasks = [...cron.getTasks().values()];
  assert.equal(tasks.length, 1, "scheduler did not register a single task");
  return tasks[0]!;
}

describe("unbounded SAM.gov scan jobs", { concurrency: false }, () => {
  before(async () => {
    installSamStub();
    installQueryGate();
    await pool.query(`
      CREATE TABLE IF NOT EXISTS watchlist_entries (
        id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        agency text NOT NULL,
        search_terms jsonb NOT NULL DEFAULT '[]'::jsonb,
        state text NOT NULL DEFAULT '',
        tcv numeric(14,2) NOT NULL DEFAULT 0,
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
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS alerts (
        id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        timestamp timestamptz NOT NULL DEFAULT now(),
        source text NOT NULL DEFAULT 'SAM.gov',
        agency_match_id integer REFERENCES watchlist_entries(id) ON DELETE SET NULL,
        opportunity_title text NOT NULL,
        solicitation_number text NOT NULL DEFAULT '',
        posted_date text NOT NULL DEFAULT '',
        response_deadline text NOT NULL DEFAULT '',
        url text NOT NULL DEFAULT '',
        match_score numeric(5,4) NOT NULL DEFAULT 0,
        watchlist_tcv numeric(14,2) NOT NULL DEFAULT 0,
        watchlist_priority text NOT NULL DEFAULT 'WATCH',
        watchlist_agency text NOT NULL DEFAULT '',
        notice_id text NOT NULL DEFAULT '',
        notes text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS scan_logs (
        id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        started_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz,
        scan_window_days integer NOT NULL DEFAULT 30,
        total_opportunities integer NOT NULL DEFAULT 0,
        total_alerts integer NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'running',
        progress_log text NOT NULL DEFAULT '',
        error_message text
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS config (
        id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        key text NOT NULL UNIQUE,
        value text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS scan_log_audit (
        id serial PRIMARY KEY,
        action text NOT NULL
      )
    `);
    await pool.query(`
      CREATE OR REPLACE FUNCTION audit_scan_log() RETURNS trigger AS $$
      BEGIN
        INSERT INTO scan_log_audit(action) VALUES (TG_OP);
        RETURN COALESCE(NEW, OLD);
      END;
      $$ LANGUAGE plpgsql
    `);
    await pool.query("DROP TRIGGER IF EXISTS scan_log_audit_trg ON scan_logs");
    await pool.query(`
      CREATE TRIGGER scan_log_audit_trg
      AFTER INSERT OR DELETE ON scan_logs
      FOR EACH ROW EXECUTE FUNCTION audit_scan_log()
    `);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    cookie = await login();
  });

  beforeEach(async () => {
    releaseSamResponses();
    gatesOn = false;
    await waitForScansToSettle().catch(() => undefined);
    await pool.query("TRUNCATE TABLE scan_logs, alerts, watchlist_entries, config RESTART IDENTITY CASCADE");
    await pool.query("DELETE FROM scan_log_audit");
    samCalls.length = 0;
    pageBuilder = oneOpportunity;
    await clearScheduler();
  });

  after(async () => {
    releaseSamResponses();
    gatesOn = false;
    await waitForScansToSettle().catch(() => undefined);
    await clearScheduler();
    https.request = originalHttpsRequest;
    pool.query = originalPoolQuery;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await pool.end();
  });

  it("rejects an anonymous scan before any scan log or SAM.gov request", async () => {
    const before = await scanInsertCount();
    const response = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false }, false);
    assert.equal(response.status, 401);
    assert.equal(samCalls.length, 0);
    assert.equal(await scanInsertCount(), before);
  });

  it("runs one signed-in scan for a default-sized keyword list", async () => {
    const terms = keywords(BUILTIN_KEYWORD_COUNT);
    const saved = await api("/api/config", {
      method: "PUT",
      body: JSON.stringify(configBody({ searchKeywords: terms, naicsCodes: [] })),
    });
    assert.equal(saved.status, 200);
    const response = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
    assert.equal(response.status, 200);
    await waitForScansToSettle();
    assert.equal(titleCount(), BUILTIN_KEYWORD_COUNT);
    assertWithinWindow(samCalls);
    assertPageBounds(samCalls);
    const rows = await scanRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "completed");
  });

  it("does not store a keyword list larger than the maximum", async () => {
    await upsertConfig("search_keywords", JSON.stringify(["kept"]));
    const response = await api("/api/config", {
      method: "PUT",
      body: JSON.stringify(configBody({ searchKeywords: keywords(MAX_SEARCH_KEYWORDS + 1) })),
    });
    assert.ok(
      response.status >= 400 && response.status < 500 && response.status !== 401 && response.status !== 413,
      `oversized keyword list was accepted with status ${response.status}`,
    );
    assert.equal(await readConfig("search_keywords"), JSON.stringify(["kept"]));
  });

  it("does not search every keyword when a stored list exceeds the maximum", async () => {
    await upsertConfig("search_keywords", JSON.stringify(keywords(MAX_SEARCH_KEYWORDS + 5)));
    await upsertConfig("naics_codes", JSON.stringify([]));
    const before = await scanInsertCount();
    const response = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
    if (response.status >= 400) {
      assert.ok(response.status < 500 && response.status !== 401);
      assert.equal(samCalls.length, 0);
      assert.equal(await scanInsertCount(), before);
      return;
    }
    await waitForScansToSettle();
    assert.ok(
      titleCount() <= MAX_SEARCH_KEYWORDS,
      `scan issued ${titleCount()} keyword searches (maximum ${MAX_SEARCH_KEYWORDS})`,
    );
    const rows = await scanRows();
    const searches = (rows[0]?.progressLog ?? "").split("\n").filter((line) => line.includes("Searching keyword:")).length;
    assert.ok(searches <= MAX_SEARCH_KEYWORDS, `progress log records ${searches} keyword searches`);
  });

  it("does not ask SAM.gov for a scan window beyond the maximum", async () => {
    await upsertConfig("search_keywords", JSON.stringify(["alpha"]));
    await upsertConfig("naics_codes", JSON.stringify([]));
    const before = await scanInsertCount();
    const response = await postScan({ scanWindowDays: 3650, useKeywords: true, useNaics: false });
    if (response.status >= 400) {
      assert.ok(response.status < 500 && response.status !== 401, `status ${response.status}`);
      assert.equal(samCalls.length, 0);
      assert.equal(await scanInsertCount(), before, "rejected scan still inserted a scan log");
      return;
    }
    await waitFor(() => samCalls.length > 0, 4000, "a SAM.gov request");
    assertWithinWindow(samCalls);
  });

  it("does not let a scheduled scan use a stored window beyond the maximum", async () => {
    await upsertConfig("search_keywords", JSON.stringify(["alpha"]));
    await upsertConfig("naics_codes", JSON.stringify([]));
    await upsertConfig("scan_window_days", "3650");
    await upsertConfig("schedule_enabled", "true");
    await upsertConfig("schedule_time", "07:00");
    const task = await armScheduler();
    await task.execute();
    await waitFor(() => samCalls.length > 0, 4000, "the scheduled SAM.gov request").catch(() => undefined);
    assertWithinWindow(samCalls);
    const rows = await scanRows();
    assert.ok(rows.every((row) => row.status !== "running"), "scheduled scan was left running");
  });

  it("stops paging before the retained opportunities exceed the maximum", async () => {
    pageBuilder = pagedOpportunities;
    await upsertConfig("search_keywords", JSON.stringify(["alpha"]));
    await upsertConfig("naics_codes", JSON.stringify([]));
    const response = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
    assert.equal(response.status, 200);
    await waitForScansToSettle();
    assertPageBounds(samCalls);
    const rows = await scanRows();
    const loggedOffset = (rows[0]?.progressLog ?? "").match(/offset=(\d+)/g) ?? [];
    for (const token of loggedOffset) {
      const offset = Number(token.slice("offset=".length));
      assert.ok(offset < MAX_OPPORTUNITIES, `progress log fetched offset ${offset}`);
    }
    assert.ok((rows[0]?.totalOpportunities ?? 0) <= MAX_OPPORTUNITIES);
  });

  it("rejects another scan request while one scan is running, without a second job", async () => {
    holdSamResponses();
    pageBuilder = () => oneOpportunity({ path: "", offset: 0, limit: 1, title: "alpha" });
    await upsertConfig("search_keywords", JSON.stringify(["alpha"]));
    await upsertConfig("naics_codes", JSON.stringify([]));

    const first = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
    assert.equal(first.status, 200);
    await waitFor(() => samCalls.length >= 1, 4000, "the first SAM.gov request");
    const insertsAfterFirst = await scanInsertCount();

    const second = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
    await delay(300);
    assert.ok(
      second.status >= 400 && second.status < 500 && second.status !== 401,
      `second scan was accepted with status ${second.status}`,
    );
    assert.equal(samCalls.length, 1, "second scan called SAM.gov");
    assert.equal(await scanInsertCount(), insertsAfterFirst, "second scan inserted a scan log before refusing");
  });

  it("starts only one scan when requests overlap before either is marked running", async () => {
    // Hold scan_logs selects and inserts until a second one is in flight, so a
    // check that runs again before the insert still lets both requests through.
    gatesOn = true;
    holdSamResponses();
    await upsertConfig("search_keywords", JSON.stringify(["alpha"]));
    await upsertConfig("naics_codes", JSON.stringify([]));
    const body = JSON.stringify({ scanWindowDays: 30, useKeywords: true, useNaics: false });

    const responses = await Promise.all([
      api("/api/scan", { method: "POST", body }),
      api("/api/scan", { method: "POST", body }),
    ]);
    const started = Date.now();
    while (samCalls.length < 2 && Date.now() - started < 1000) await delay(20);

    const accepted = responses.filter((response) => response.status < 400);
    const rejected = responses.filter((response) => response.status >= 400);
    assert.equal(accepted.length, 1, `accepted statuses ${responses.map((response) => response.status).join(",")}`);
    assert.equal(rejected.length, 1, `expected one rejection, got ${rejected.map((response) => response.status).join(",")}`);
    assert.ok(rejected[0] && rejected[0].status < 500 && rejected[0].status !== 401);
    assert.equal(samCalls.length, 1, `overlapping scans issued ${samCalls.length} SAM.gov requests`);
    assert.equal(await scanInsertCount(), 1, "overlapping scans inserted more than one scan log");
  });

  it("does not start a scheduled scan while a manual scan is running", async () => {
    holdSamResponses();
    await upsertConfig("search_keywords", JSON.stringify(["alpha"]));
    await upsertConfig("naics_codes", JSON.stringify([]));
    await upsertConfig("scan_window_days", "30");
    await upsertConfig("schedule_enabled", "true");
    await upsertConfig("schedule_time", "07:00");
    const task = await armScheduler();

    const first = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
    assert.equal(first.status, 200);
    await waitFor(() => samCalls.length >= 1, 4000, "the manual SAM.gov request");

    await task.execute();
    const started = Date.now();
    while (samCalls.length < 2 && Date.now() - started < 1000) await delay(20);

    assert.equal(samCalls.length, 1, "scheduled scan called SAM.gov while a scan was running");
    assert.equal(await scanInsertCount(), 1, "scheduled scan inserted a second scan log");
  });

  it("starts only one scan when two scheduled runs overlap", async () => {
    // Same overlap gate as the manual route: both scheduled runs pass a
    // non-atomic "is a scan running?" read before either inserts.
    gatesOn = true;
    holdSamResponses();
    await upsertConfig("search_keywords", JSON.stringify(["alpha"]));
    await upsertConfig("naics_codes", JSON.stringify([]));
    await upsertConfig("scan_window_days", "30");
    await upsertConfig("schedule_enabled", "true");
    await upsertConfig("schedule_time", "07:00");
    const task = await armScheduler();

    await Promise.all([task.execute(), task.execute()]);
    const started = Date.now();
    while (samCalls.length < 2 && Date.now() - started < 1000) await delay(20);

    assert.equal(samCalls.length, 1, `overlapping scheduled scans issued ${samCalls.length} SAM.gov requests`);
    assert.equal(await scanInsertCount(), 1, "overlapping scheduled scans inserted more than one scan log");
  });
});
