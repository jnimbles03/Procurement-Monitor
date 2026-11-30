/**
 * Spec for the alert and scan list page-size bug.
 *
 * These tests fail while a signed-in caller can choose a limit or offset that
 * the handlers pass to the database without a maximum. They pass once:
 * - limit is capped at 200 (larger values are rejected or clamped before the
 *   page query runs), and
 * - negative or non-numeric limit and offset values are rejected before any
 *   page query is issued.
 *
 * GET /api/alerts and GET /api/scan both take a caller-supplied limit. The
 * alerts route also takes offset. Analytics limits are already clamped and
 * are not part of this bug.
 */
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { Pool } from "pg";

const MAX_PAGE_SIZE = 200;
const SEEDED_ROWS = MAX_PAGE_SIZE + 50;

process.env.DATABASE_URL ??=
  "postgres:///procurement_monitor?host=/var/run/postgresql";
process.env.SESSION_SECRET ??= "test-only-session-secret";
process.env.LOG_LEVEL ??= "silent";
process.env.NODE_ENV ??= "production";

type RecordedQuery = { text: string; values: unknown[] };

const recorded: RecordedQuery[] = [];

const { pool } = (await import("@workspace/db")) as { pool: Pool };

const originalQuery = pool.query.bind(pool);
pool.query = function recordQuery(text: unknown, values?: unknown, cb?: unknown) {
  const sqlText = typeof text === "string" ? text : (text as { text?: string } | null)?.text;
  const sqlValues = Array.isArray(values)
    ? values
    : text && typeof text === "object" && Array.isArray((text as { values?: unknown[] }).values)
      ? (text as { values: unknown[] }).values
      : [];
  if (typeof sqlText === "string") {
    recorded.push({ text: sqlText, values: [...sqlValues] });
  }
  return originalQuery(text as never, values as never, cb as never);
} as typeof pool.query;

const { default: app } = await import("../src/app.ts");

function signSessionId(sessionId: string, secret: string): string {
  const mac = createHmac("sha256", secret).update(sessionId).digest("base64").replace(/=+$/, "");
  return `${sessionId}.${mac}`;
}

let baseUrl = "";
let server: http.Server;
let sessionCookie = "";

function queriesOn(queries: RecordedQuery[], table: string): RecordedQuery[] {
  const quoted = `"${table}"`;
  return queries.filter((query) => {
    const text = query.text.trim().toLowerCase();
    return (text.startsWith("select") || text.startsWith("with")) && query.text.includes(quoted);
  });
}

function pageSelects(queries: RecordedQuery[], table: string): RecordedQuery[] {
  return queriesOn(queries, table).filter((query) => !/\bcount\s*\(/i.test(query.text));
}

function limitValue(query: RecordedQuery): number | undefined {
  const placeholder = query.text.match(/\blimit\s+\$(\d+)/i);
  if (placeholder) {
    const raw = query.values[Number(placeholder[1]) - 1];
    const numeric = typeof raw === "number" ? raw : Number(raw);
    return numeric;
  }
  const literal = query.text.match(/\blimit\s+(-?\d+(?:\.\d+)?)/i);
  if (literal) return Number(literal[1]);
  return undefined;
}

function assertNoTableRead(queries: RecordedQuery[], table: string): void {
  const reads = queriesOn(queries, table);
  assert.equal(
    reads.length,
    0,
    `a ${table} query ran before the request was refused:\n${reads
      .map((query) => `${query.text} values=${JSON.stringify(query.values)}`)
      .join("\n")}`,
  );
}

function statusText(response: { status: number; body: string }): string {
  return `status ${response.status}: ${response.body.slice(0, 180)}`;
}

function assertPageQueriesAreCapped(queries: RecordedQuery[], table: string): void {
  const pages = pageSelects(queries, table);
  assert.ok(pages.length > 0, `expected a capped ${table} page query`);
  for (const query of pages) {
    const limit = limitValue(query);
    assert.ok(
      typeof limit === "number" && Number.isFinite(limit) && limit >= 0 && limit <= MAX_PAGE_SIZE,
      `page query limit ${String(limit)} is outside 0..${MAX_PAGE_SIZE}: ${query.text} values=${JSON.stringify(query.values)}`,
    );
  }
}

async function request(path: string, cookie?: string): Promise<{ status: number; body: string }> {
  const response = await fetch(baseUrl + path, {
    headers: cookie ? { cookie } : {},
  });
  return { status: response.status, body: await response.text() };
}

function parsedRows(body: string): unknown[] {
  const parsed = JSON.parse(body) as { data?: unknown[] } | unknown[];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.data)) return parsed.data;
  assert.fail(`response was not a page of rows: ${body.slice(0, 300)}`);
}

before(async () => {
  await pool.query(`DROP TABLE IF EXISTS alerts, scan_logs, watchlist_entries, session CASCADE`);
  await pool.query(`
    CREATE TABLE watchlist_entries (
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
    )
  `);
  await pool.query(`
    CREATE TABLE alerts (
      id serial PRIMARY KEY,
      timestamp timestamptz NOT NULL DEFAULT now(),
      source text NOT NULL DEFAULT 'SAM.gov',
      agency_match_id integer REFERENCES watchlist_entries (id) ON DELETE SET NULL,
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
    )
  `);
  await pool.query(`
    CREATE TABLE scan_logs (
      id serial PRIMARY KEY,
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
    CREATE TABLE "session" (
      "sid" varchar NOT NULL COLLATE "default",
      "sess" json NOT NULL,
      "expire" timestamp(6) NOT NULL
    )
  `);
  await pool.query(
    `ALTER TABLE "session" ADD CONSTRAINT "session_pkey" PRIMARY KEY ("sid") NOT DEFERRABLE INITIALLY IMMEDIATE`,
  );

  await pool.query(
    `INSERT INTO alerts (opportunity_title, timestamp)
     SELECT 'Opportunity ' || i, now() - (i || ' seconds')::interval
     FROM generate_series(1, $1) AS i`,
    [SEEDED_ROWS],
  );
  await pool.query(
    `INSERT INTO scan_logs (status, progress_log, started_at)
     SELECT 'completed', 'log ' || i, now() - (i || ' seconds')::interval
     FROM generate_series(1, $1) AS i`,
    [SEEDED_ROWS],
  );

  const sessionId = randomBytes(16).toString("hex");
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  await pool.query(`INSERT INTO "session" (sid, sess, expire) VALUES ($1, $2, $3)`, [
    sessionId,
    {
      cookie: {
        originalMaxAge: 60 * 60 * 1000,
        expires,
        secure: false,
        httpOnly: true,
        path: "/",
        sameSite: "lax",
      },
      userEmail: "analyst@docusign.com",
    },
    expires,
  ]);
  const signed = signSessionId(sessionId, process.env.SESSION_SECRET!);
  sessionCookie = `connect.sid=${encodeURIComponent(`s:${signed}`)}`;

  recorded.length = 0;

  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  await pool.end();
});

function takeQueries(): RecordedQuery[] {
  const queries = recorded.splice(0, recorded.length);
  return queries;
}

test("a signed-in caller with a normal alert page receives only that page", async () => {
  const response = await request("/api/alerts?limit=50&offset=5", sessionCookie);
  const queries = takeQueries();
  assert.equal(response.status, 200);
  const rows = parsedRows(response.body) as { opportunityTitle?: string; opportunity_title?: string }[];
  assert.equal(rows.length, 50);
  assertPageQueriesAreCapped(queries, "alerts");
  const limits = pageSelects(queries, "alerts").map(limitValue);
  assert.ok(limits.every((limit) => limit === 50), `expected limit 50, got ${limits.join(",")}`);
  const first = rows[0]?.opportunityTitle ?? rows[0]?.opportunity_title;
  assert.equal(first, "Opportunity 6");
});

test("an uncapped alert limit is not used as the database page size", async () => {
  const response = await request("/api/alerts?limit=1000000&offset=0", sessionCookie);
  const queries = takeQueries();
  if (response.status === 400 || response.status === 422) {
    assertNoTableRead(queries, "alerts");
    return;
  }
  assert.equal(response.status, 200, statusText(response));
  assertPageQueriesAreCapped(queries, "alerts");
  const rows = parsedRows(response.body);
  assert.ok(rows.length <= MAX_PAGE_SIZE, `response contained ${rows.length} alerts`);
  assert.ok(rows.length < SEEDED_ROWS, "response contained every stored alert");
});

test("an alert limit one past the maximum is not used as the database page size", async () => {
  const response = await request(`/api/alerts?limit=${MAX_PAGE_SIZE + 1}&offset=0`, sessionCookie);
  const queries = takeQueries();
  if (response.status === 400 || response.status === 422) {
    assertNoTableRead(queries, "alerts");
    return;
  }
  assert.equal(response.status, 200, statusText(response));
  assertPageQueriesAreCapped(queries, "alerts");
  assert.ok(parsedRows(response.body).length <= MAX_PAGE_SIZE);
});

test("a negative alert limit is rejected before the alerts page query", async () => {
  const response = await request("/api/alerts?limit=-1&offset=0", sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "alerts");
});

test("a non-numeric alert limit is rejected before the alerts page query", async () => {
  const response = await request("/api/alerts?limit=not-a-number&offset=0", sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "alerts");
});

test("an empty alert limit is rejected before the alerts page query", async () => {
  const response = await request("/api/alerts?limit=&offset=0", sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "alerts");
});

test("a non-finite alert limit is rejected before the alerts page query", async () => {
  const response = await request(`/api/alerts?limit=${"9".repeat(400)}&offset=0`, sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "alerts");
});

test("a negative alert offset is rejected before the alerts page query", async () => {
  const response = await request("/api/alerts?limit=10&offset=-1", sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "alerts");
});

test("a non-numeric alert offset is rejected before the alerts page query", async () => {
  const response = await request("/api/alerts?limit=10&offset=not-a-number", sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "alerts");
});

test("an empty alert offset is rejected before the alerts page query", async () => {
  const response = await request("/api/alerts?limit=10&offset=", sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "alerts");
});

test("an unauthenticated alert list does not query the alert page", async () => {
  const response = await request("/api/alerts?limit=1000000&offset=0");
  const queries = takeQueries();
  assert.equal(response.status, 401);
  assertNoTableRead(queries, "alerts");
});

test("a signed-in caller with a normal scan page receives only that page", async () => {
  const response = await request("/api/scan?limit=20", sessionCookie);
  const queries = takeQueries();
  assert.equal(response.status, 200);
  assert.equal(parsedRows(response.body).length, 20);
  assertPageQueriesAreCapped(queries, "scan_logs");
  const limits = pageSelects(queries, "scan_logs").map(limitValue);
  assert.ok(limits.every((limit) => limit === 20), `expected limit 20, got ${limits.join(",")}`);
});

test("an uncapped scan limit is not used as the database page size", async () => {
  const response = await request("/api/scan?limit=1000000", sessionCookie);
  const queries = takeQueries();
  if (response.status === 400 || response.status === 422) {
    assertNoTableRead(queries, "scan_logs");
    return;
  }
  assert.equal(response.status, 200, statusText(response));
  assertPageQueriesAreCapped(queries, "scan_logs");
  const rows = parsedRows(response.body);
  assert.ok(rows.length <= MAX_PAGE_SIZE, `response contained ${rows.length} scan logs`);
  assert.ok(rows.length < SEEDED_ROWS, "response contained every stored scan log");
});

test("a negative scan limit is rejected before the scan page query", async () => {
  const response = await request("/api/scan?limit=-1", sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "scan_logs");
});

test("a non-numeric scan limit is rejected before the scan page query", async () => {
  const response = await request("/api/scan?limit=not-a-number", sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "scan_logs");
});

test("an empty scan limit is rejected before the scan page query", async () => {
  const response = await request("/api/scan?limit=", sessionCookie);
  const queries = takeQueries();
  assert.ok(response.status === 400 || response.status === 422, statusText(response));
  assertNoTableRead(queries, "scan_logs");
});
