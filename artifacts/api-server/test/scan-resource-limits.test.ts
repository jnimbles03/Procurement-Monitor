/**
 * Spec for the opportunity-scan resource limits.
 *
 * These tests call the real scan route, config route, and daily scheduler.
 * SAM.gov is not contacted: the HTTPS request axios builds is answered
 * locally with the documented opportunities search JSON shape
 * (opportunitiesData / totalRecords / limit / offset).
 *
 * The suite fails while a signed-in caller can:
 * - keep paging after a full page of 1000,
 * - search an uncapped keyword list or NAICS list,
 * - send a posted-date window longer than one year,
 * - run overlapping scans, or
 * - start another scan immediately after one has started.
 *
 * Bounds a fix must enforce:
 * - at most one SAM request per keyword query and per NAICS query
 * - at most 25 keyword queries per scan
 * - at most 10 NAICS codes in that query
 * - postedFrom/postedTo span at most 365 days (366 allowed for calendar rounding)
 * - a second scan is refused with 409 or 429, and no scan log row is inserted
 *   for the refused request, until 2000ms after the newest scan log
 * - PUT /api/config stores at most those keyword, NAICS, and window limits
 *
 * Run (Postgres must already have the Drizzle schema):
 *   DATABASE_URL=<postgres url> \
 *   SAM_API_KEY=placeholder-sam-api-key \
 *   SESSION_SECRET=placeholder-session-secret \
 *   node --import tsx --test --test-concurrency=1 \
 *     artifacts/api-server/test/scan-resource-limits.test.ts
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { after, before, beforeEach, test } from "node:test";
import { Readable } from "node:stream";
import type { AddressInfo } from "node:net";
import { eq, desc } from "drizzle-orm";

const MAX_SCAN_WINDOW_DAYS = 365;
const MAX_KEYWORDS = 25;
const MAX_NAICS_CODES = 10;
const MIN_REPEAT_SCAN_INTERVAL_MS = 2000;
const PAGE_SIZE = 1000;
const FULL_PAGES_BEFORE_SHORT = 3;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required");
}
process.env.SAM_API_KEY = "placeholder-sam-api-key";
process.env.SESSION_SECRET ??= "placeholder-session-secret";
process.env.LOG_LEVEL = "silent";
process.env.NODE_ENV = "test";
delete process.env.HTTP_PROXY;
delete process.env.HTTPS_PROXY;
delete process.env.http_proxy;
delete process.env.https_proxy;
delete process.env.ALL_PROXY;

type SamParams = Record<string, string>;

type Stub = {
  mode: "short" | "full";
  hold: Promise<void> | null;
  calls: SamParams[];
};

const stub: Stub = { mode: "short", hold: null, calls: [] };

const originalHttpsRequest = https.request;

function installSamStub(): void {
  https.request = function stubbedHttpsRequest(
    this: unknown,
    options: https.RequestOptions | string | URL,
    callback?: (res: http.IncomingMessage) => void,
  ) {
    if (typeof options !== "object" || options === null || !("hostname" in options)) {
      throw new Error("refusing non-option HTTPS request during scan limit tests");
    }
    const hostname = String(options.hostname ?? "");
    if (hostname !== "api.sam.gov") {
      throw new Error(`refusing outbound HTTPS to ${hostname}`);
    }
    const path = String(options.path ?? "/");
    const parsed = new URL(path, "https://api.sam.gov");
    const params = Object.fromEntries(parsed.searchParams.entries());
    delete params.api_key;
    stub.calls.push(params);

    const req = new EventEmitter() as EventEmitter & {
      end: (...args: unknown[]) => typeof req;
      write: () => typeof req;
      abort: () => void;
      destroy: () => typeof req;
      setTimeout: () => typeof req;
      setHeader: () => void;
      removeHeader: () => void;
      getHeader: () => undefined;
      finished: boolean;
    };
    req.end = () => {
      void Promise.resolve(stub.hold).then(() => {
        const body = Buffer.from(JSON.stringify(samBody(params)), "utf8");
        const res = Readable.from([body]) as Readable & http.IncomingMessage;
        res.statusCode = 200;
        res.statusMessage = "OK";
        res.headers = {
          "content-type": "application/json",
          "content-length": String(body.length),
        };
        res.destroy = ((error?: Error) => {
          if (error) res.emit("error", error);
          return res;
        }) as http.IncomingMessage["destroy"];
        callback?.(res);
      });
      return req;
    };
    req.write = () => req;
    req.abort = () => {
      req.emit("abort");
    };
    req.destroy = () => req;
    req.setTimeout = () => req;
    req.setHeader = () => undefined;
    req.removeHeader = () => undefined;
    req.getHeader = () => undefined;
    req.finished = false;
    return req as unknown as http.ClientRequest;
  } as typeof https.request;
}

function samBody(params: SamParams): {
  totalRecords: number;
  limit: number;
  offset: number;
  opportunitiesData: { noticeId: string; title: string; description: string }[];
} {
  const offset = Number(params.offset ?? "0");
  const queryKey = params.title || params.ncode || "query";
  if (stub.mode === "short" || Math.floor(offset / PAGE_SIZE) >= FULL_PAGES_BEFORE_SHORT) {
    return {
      totalRecords: 1,
      limit: Number(params.limit ?? PAGE_SIZE),
      offset,
      opportunitiesData: [
        {
          noticeId: `${queryKey}-${offset}-only`,
          title: `Notice ${queryKey}`,
          description: "contract management",
        },
      ],
    };
  }
  const opportunitiesData = Array.from({ length: PAGE_SIZE }, (_, index) => ({
    noticeId: `${queryKey}-${offset}-${index}`,
    title: `Notice ${queryKey} ${index}`,
    description: "contract management",
  }));
  return {
    totalRecords: PAGE_SIZE * FULL_PAGES_BEFORE_SHORT + 1,
    limit: Number(params.limit ?? PAGE_SIZE),
    offset,
    opportunitiesData,
  };
}

const { default: app } = await import("../src/app.ts");
const { sessionMiddleware } = await import("../src/lib/auth.ts");
const { initScheduler, stopScheduler } = await import("../src/services/scheduler.ts");
const { db, pool, configTable, scanLogsTable } = await import("@workspace/db");
const nodeCron = await import("node-cron");

type CronTask = { execute: () => Promise<unknown>; stop: () => void; destroy: () => void };

function scheduledTasks(): CronTask[] {
  const mod = nodeCron as unknown as {
    getTasks?: () => Map<string, CronTask>;
    default?: { getTasks?: () => Map<string, CronTask> };
  };
  const map = mod.getTasks?.() ?? mod.default?.getTasks?.();
  return map ? [...map.values()] : [];
}

function destroyScheduledTasks(): void {
  stopScheduler();
  for (const task of scheduledTasks()) {
    task.stop();
    task.destroy();
  }
}

let baseUrl = "";
let cookie = "";
let server: http.Server;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mintSessionCookie(): Promise<string> {
  const sessionServer = http.createServer((req, res) => {
    sessionMiddleware(req, res, () => {
      req.session.userEmail = "analyst@docusign.com";
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => sessionServer.listen(0, "127.0.0.1", () => resolve()));
  const address = sessionServer.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${address.port}/`);
  const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get("set-cookie");
  await new Promise<void>((resolve, reject) => sessionServer.close((err) => (err ? reject(err) : resolve())));
  if (!setCookie) throw new Error("session cookie was not issued");
  return setCookie.split(";")[0] ?? setCookie;
}

async function seedConfig(values: Record<string, string>): Promise<void> {
  await db.delete(configTable);
  if (Object.keys(values).length === 0) return;
  await db.insert(configTable).values(Object.entries(values).map(([key, value]) => ({ key, value })));
}

async function scanLogCount(): Promise<number> {
  const rows = await db.select({ id: scanLogsTable.id }).from(scanLogsTable);
  return rows.length;
}

async function newestScanLog() {
  const [row] = await db.select().from(scanLogsTable).orderBy(desc(scanLogsTable.id)).limit(1);
  return row;
}

async function waitForScan(id: number) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const [row] = await db.select().from(scanLogsTable).where(eq(scanLogsTable.id, id));
    if (row && row.status !== "running") return row;
    await delay(40);
  }
  const [row] = await db.select().from(scanLogsTable).where(eq(scanLogsTable.id, id));
  throw new Error(`scan ${id} did not finish: ${row?.status} ${row?.errorMessage ?? ""} ${row?.progressLog ?? ""}`);
}

async function waitForNewestScan(previousId: number) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const row = await newestScanLog();
    if (row && row.id > previousId && row.status !== "running") return row;
    await delay(40);
  }
  const row = await newestScanLog();
  throw new Error(`scheduled scan did not finish: ${row?.status} ${row?.errorMessage ?? ""} ${row?.progressLog ?? ""}`);
}

function postedWindowDays(from: string, to: string): number {
  const [fromMonth, fromDay, fromYear] = from.split("/").map(Number);
  const [toMonth, toDay, toYear] = to.split("/").map(Number);
  const start = Date.UTC(fromYear, fromMonth - 1, fromDay);
  const end = Date.UTC(toYear, toMonth - 1, toDay);
  return Math.round((end - start) / 86_400_000);
}

function assertPagesCapped(calls: SamParams[]): void {
  const byQuery = new Map<string, SamParams[]>();
  for (const call of calls) {
    const key = `${call.title ?? ""}||${call.ncode ?? ""}`;
    const group = byQuery.get(key) ?? [];
    group.push(call);
    byQuery.set(key, group);
  }
  for (const [key, group] of byQuery) {
    assert.ok(
      group.length <= 1,
      `query ${key} issued ${group.length} SAM requests (offsets ${group.map((call) => call.offset).join(",")})`,
    );
    assert.equal(group[0]?.offset ?? "0", "0");
    assert.equal(group[0]?.limit, String(PAGE_SIZE));
  }
}

function assertWindowCapped(calls: SamParams[]): void {
  for (const call of calls) {
    const days = postedWindowDays(call.postedFrom, call.postedTo);
    assert.ok(days <= MAX_SCAN_WINDOW_DAYS + 1, `posted range was ${days} days (${call.postedFrom} to ${call.postedTo})`);
  }
}

async function postScan(body: Record<string, unknown>, signal?: AbortSignal) {
  const response = await fetch(`${baseUrl}/api/scan`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed as { id?: number; status?: string; error?: string } };
}

async function putConfig(body: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}/api/config`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

async function getConfig() {
  const response = await fetch(`${baseUrl}/api/config`, { headers: { cookie } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function keywords(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `kw-${String(index).padStart(3, "0")}`);
}

function naics(count: number): string[] {
  return Array.from({ length: count }, (_, index) => String(541000 + index));
}

function configPayload(overrides: Record<string, unknown> = {}) {
  return {
    scanWindowDays: 30,
    matchThreshold: 0.4,
    searchKeywords: ["alpha", "beta"],
    naicsCodes: ["541511", "541512"],
    scheduleEnabled: false,
    scheduleTime: "07:00",
    emailEnabled: false,
    emailSmtpServer: "smtp.example.com",
    emailSmtpPort: 587,
    emailSenderEmail: "",
    emailRecipients: [],
    ...overrides,
  };
}

before(async () => {
  installSamStub();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  cookie = await mintSessionCookie();
});

beforeEach(async () => {
  destroyScheduledTasks();
  stub.mode = "short";
  stub.hold = null;
  stub.calls.length = 0;
  await db.delete(scanLogsTable);
  await db.delete(configTable);
  await delay(MIN_REPEAT_SCAN_INTERVAL_MS);
});

after(async () => {
  destroyScheduledTasks();
  https.request = originalHttpsRequest;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  await pool.end();
});

test("bounded scan still records a short page from each enabled query", async () => {
  await seedConfig({
    search_keywords: JSON.stringify(["alpha", "beta"]),
    naics_codes: JSON.stringify(["541511", "541512"]),
    scan_window_days: "30",
  });

  const response = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: true });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.status, "running");
  const finished = await waitForScan(response.body.id!);
  assert.equal(finished.status, "completed", finished.errorMessage ?? finished.progressLog);
  assert.equal(finished.totalOpportunities, 3);

  const titles = stub.calls.map((call) => call.title).filter(Boolean).sort();
  assert.deepEqual(titles, ["alpha", "beta"]);
  const ncodeCalls = stub.calls.filter((call) => call.ncode);
  assert.equal(ncodeCalls.length, 1);
  assert.deepEqual(ncodeCalls[0].ncode.split(",").sort(), ["541511", "541512"]);
  assertPagesCapped(stub.calls);
  assertWindowCapped(stub.calls);
});

test("a full SAM page does not trigger another offset request", async () => {
  stub.mode = "full";
  await seedConfig({
    search_keywords: JSON.stringify(["alpha"]),
    naics_codes: JSON.stringify(["541511"]),
    scan_window_days: "30",
  });

  const response = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: true });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const finished = await waitForScan(response.body.id!);
  assert.equal(finished.status, "completed", finished.errorMessage ?? finished.progressLog);
  assert.ok(
    finished.totalOpportunities <= PAGE_SIZE * 2,
    `retained ${finished.totalOpportunities} opportunities`,
  );
  assertPagesCapped(stub.calls);
  assert.ok(stub.calls.length <= 2, `issued ${stub.calls.length} SAM requests`);
});

test("keyword queries issued for one scan stay within the cap", async () => {
  const many = keywords(80);
  await seedConfig({
    search_keywords: JSON.stringify(many),
    naics_codes: JSON.stringify([]),
    scan_window_days: "30",
  });

  const response = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const finished = await waitForScan(response.body.id!);
  assert.equal(finished.status, "completed", finished.errorMessage ?? finished.progressLog);

  const titles = stub.calls.map((call) => call.title).filter(Boolean);
  assert.ok(titles.length >= 1, "scan issued no keyword query");
  assert.ok(titles.length <= MAX_KEYWORDS, `issued ${titles.length} keyword queries`);
  assert.ok(titles.every((title) => many.includes(title)));
  assertPagesCapped(stub.calls);
});

test("NAICS codes sent in one scan stay within the cap", async () => {
  const many = naics(30);
  await seedConfig({
    search_keywords: JSON.stringify([]),
    naics_codes: JSON.stringify(many),
    scan_window_days: "30",
  });

  const response = await postScan({ scanWindowDays: 30, useKeywords: false, useNaics: true });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const finished = await waitForScan(response.body.id!);
  assert.equal(finished.status, "completed", finished.errorMessage ?? finished.progressLog);

  const ncodeCalls = stub.calls.filter((call) => call.ncode);
  assert.equal(ncodeCalls.length, 1);
  const codes = ncodeCalls[0].ncode.split(",").filter(Boolean);
  assert.ok(codes.length >= 1, "NAICS query was empty");
  assert.ok(codes.length <= MAX_NAICS_CODES, `sent ${codes.length} NAICS codes`);
  assert.ok(codes.every((code) => many.includes(code)));
});

test("scan window sent to SAM stays within one year", async () => {
  await seedConfig({
    search_keywords: JSON.stringify(["alpha"]),
    naics_codes: JSON.stringify([]),
    scan_window_days: "30",
  });
  const logsBefore = await scanLogCount();
  const response = await postScan({ scanWindowDays: 800, useKeywords: true, useNaics: false });

  if (response.status === 400 || response.status === 422) {
    await delay(300);
    assert.equal(stub.calls.length, 0, "refused scan called SAM.gov");
    assert.equal(await scanLogCount(), logsBefore, "refused scan inserted a scan log");
    return;
  }

  assert.equal(response.status, 200, JSON.stringify(response.body));
  const finished = await waitForScan(response.body.id!);
  assert.equal(finished.status, "completed", (finished.errorMessage ?? "").slice(0, 200));
  assertWindowCapped(stub.calls);
});

test("overlapping scan requests do not start a second SAM walk", async () => {
  await seedConfig({
    search_keywords: JSON.stringify(["alpha"]),
    naics_codes: JSON.stringify([]),
    scan_window_days: "30",
  });
  let releaseHold = () => {};
  stub.hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  const logsBefore = await scanLogCount();

  try {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        postScan(
          { scanWindowDays: 30, useKeywords: true, useNaics: false },
          AbortSignal.timeout(3000),
        ),
      ),
    );
    const accepted = responses.filter((response) => response.status >= 200 && response.status < 300);
    const refused = responses.filter((response) => response.status === 409 || response.status === 429);
    assert.equal(accepted.length, 1, `accepted statuses ${responses.map((response) => response.status).join(",")}`);
    assert.equal(refused.length, responses.length - 1);
    assert.equal(await scanLogCount(), logsBefore + 1, "refused scans inserted scan logs");
  } finally {
    releaseHold();
  }

  const acceptedLog = await newestScanLog();
  assert.ok(acceptedLog);
  const finished = await waitForScan(acceptedLog.id);
  assert.equal(finished.status, "completed", finished.errorMessage ?? finished.progressLog);
  assert.equal(stub.calls.length, 1, `SAM was called ${stub.calls.length} times`);
});

test("a scan started immediately after another is refused before any SAM request", async () => {
  await seedConfig({
    search_keywords: JSON.stringify(["alpha"]),
    naics_codes: JSON.stringify([]),
    scan_window_days: "30",
  });

  const first = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  await waitForScan(first.body.id!);
  const callsAfterFirst = stub.calls.length;
  const logsAfterFirst = await scanLogCount();

  const second = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
  assert.ok(second.status === 409 || second.status === 429, `status ${second.status}`);
  assert.equal(stub.calls.length, callsAfterFirst, "refused scan called SAM.gov");
  assert.equal(await scanLogCount(), logsAfterFirst, "refused scan inserted a scan log");

  await delay(MIN_REPEAT_SCAN_INTERVAL_MS);
  const third = await postScan({ scanWindowDays: 30, useKeywords: true, useNaics: false });
  assert.equal(third.status, 200, JSON.stringify(third.body));
  const finished = await waitForScan(third.body.id!);
  assert.equal(finished.status, "completed", finished.errorMessage ?? finished.progressLog);
});

test("scheduled scan uses the same keyword, NAICS, window, and page caps", async () => {
  stub.mode = "full";
  await seedConfig({
    search_keywords: JSON.stringify(keywords(40)),
    naics_codes: JSON.stringify(naics(30)),
    scan_window_days: "800",
    schedule_enabled: "true",
    schedule_time: "03:15",
  });

  const previousId = (await newestScanLog())?.id ?? 0;
  await initScheduler();
  const tasks = scheduledTasks();
  assert.equal(tasks.length, 1, "scheduler did not register a task");
  await tasks[0].execute();
  const finished = await waitForNewestScan(previousId);

  const titles = stub.calls.map((call) => call.title).filter(Boolean);
  assert.ok(titles.length >= 1 && titles.length <= MAX_KEYWORDS, `keyword queries: ${titles.length}`);
  const ncodeCalls = stub.calls.filter((call) => call.ncode);
  assert.equal(ncodeCalls.length, 1);
  const codes = ncodeCalls[0].ncode.split(",").filter(Boolean);
  assert.ok(codes.length >= 1 && codes.length <= MAX_NAICS_CODES, `NAICS codes: ${codes.length}`);
  assertWindowCapped(stub.calls);
  assertPagesCapped(stub.calls);
  assert.equal(finished.status, "completed", (finished.errorMessage ?? "").slice(0, 200));
  assert.ok(
    (finished.totalOpportunities ?? 0) <= PAGE_SIZE * 2,
    `retained ${finished.totalOpportunities} opportunities`,
  );
});

test("config update does not store an oversized keyword list, NAICS list, or window", async () => {
  const baseline = await putConfig(configPayload());
  assert.equal(baseline.status, 200, JSON.stringify(baseline.body));

  const updated = await putConfig(
    configPayload({
      scanWindowDays: 800,
      searchKeywords: keywords(80),
      naicsCodes: naics(30),
    }),
  );
  const stored = updated.status === 200 ? updated.body : (await getConfig()).body;
  const storedKeywords = stored.searchKeywords as string[];
  const storedNaics = stored.naicsCodes as string[];
  const storedWindow = stored.scanWindowDays as number;

  assert.ok(storedKeywords.length <= MAX_KEYWORDS, `stored ${storedKeywords.length} keywords`);
  assert.ok(storedNaics.length <= MAX_NAICS_CODES, `stored ${storedNaics.length} NAICS codes`);
  assert.ok(storedWindow <= MAX_SCAN_WINDOW_DAYS, `stored window ${storedWindow}`);

  const reread = await getConfig();
  assert.ok((reread.body.searchKeywords as string[]).length <= MAX_KEYWORDS);
  assert.ok((reread.body.naicsCodes as string[]).length <= MAX_NAICS_CODES);
  assert.ok((reread.body.scanWindowDays as number) <= MAX_SCAN_WINDOW_DAYS);
});
