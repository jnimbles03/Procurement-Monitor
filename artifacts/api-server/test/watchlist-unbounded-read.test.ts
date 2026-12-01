/**
 * Spec for the uncapped watchlist read.
 *
 * These tests fail while a signed-in user can grow `watchlist_entries` without
 * a maximum and while the list handlers below build one in-memory JSON body
 * from every matching row. They pass once both of these bounds exist:
 *
 * - The table never holds more than MAX_WATCHLIST_ROWS rows. POST /api/watchlist
 *   and POST /api/watchlist/import that would go past the cap respond 409 and
 *   insert none of that request's rows. The cap is the number of stored rows,
 *   enforced so two concurrent requests cannot both pass a check and then insert.
 * - Each response from the list operations below contains at most MAX_PAGE_SIZE
 *   records. `page` is 1-based and defaults to 1. `pageSize` and `limit` never
 *   raise that ceiling. Pages do not overlap, and together they cover every
 *   record the operation would otherwise return.
 *
 * List operations covered here:
 * - GET /api/watchlist
 * - GET /api/analytics/rebid-timeline
 * - GET /api/analytics/win-back-readiness
 * - GET /api/analytics/tcv-by-priority
 * - GET /api/analytics/competitor-breakdown
 *
 * Not covered: GET /api/analytics/federal-expiry selects the looked-up rows but
 * its SELECT fails in PostgreSQL (EXTRACT over a date subtraction) and returns
 * 500, so it never builds the JSON body. POST /api/watchlist/enrich-usaspending
 * and POST /api/scan select every watchlist row, then call an external API and
 * return a summary rather than the rows. GET /api/watchlist/:id returns one row.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, describe, test } from "node:test";
import type { AddressInfo } from "node:net";
import { pool } from "@workspace/db";
import app from "../src/app.ts";

const MAX_WATCHLIST_ROWS = 100;
const MAX_PAGE_SIZE = 25;
const SIGNED_IN_EMAIL = "analyst@docusign.com";

let baseUrl = "";
let server: Server;
let signedInCookie = "";

function marker(index: number): string {
  return `«WL-${String(index).padStart(4, "0")}»`;
}

async function storedRowCount(): Promise<number> {
  const result = await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM watchlist_entries");
  return Number(result.rows[0]?.count ?? "0");
}

async function resetWatchlist(): Promise<void> {
  await pool.query("TRUNCATE watchlist_entries RESTART IDENTITY CASCADE");
}

function cookieHeaderFrom(response: Response): string {
  const setCookies = response.headers.getSetCookie();
  const pairs = setCookies.map((value) => value.split(";")[0]?.trim() ?? "").filter(Boolean);
  if (pairs.length === 0) {
    throw new Error(`login response did not set a session cookie (status ${response.status})`);
  }
  return pairs.join("; ");
}

async function request(
  method: string,
  path: string,
  options: { cookie?: string; json?: unknown; form?: FormData } = {},
): Promise<{ status: number; text: string }> {
  const headers = new Headers();
  if (options.cookie) headers.set("cookie", options.cookie);
  let body: BodyInit | undefined;
  if (options.form) {
    body = options.form;
  } else if (options.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.json);
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body });
  const text = await response.text();
  return { status: response.status, text };
}

function entryBody(tag: string, notes = "lost-deal note"): Record<string, unknown> {
  return {
    agency: tag,
    searchTerms: ["electronic signature"],
    state: "VA",
    tcv: "125000.00",
    reason: "incumbent retained",
    competitor: tag,
    rebidWindowStart: "2026-06-01",
    rebidWindowEnd: "2026-12-01",
    priority: tag,
    notes,
  };
}

async function postEntry(tag: string, notes?: string): Promise<{ status: number; text: string }> {
  return request("POST", "/api/watchlist", { cookie: signedInCookie, json: entryBody(tag, notes) });
}

async function seedStoredRows(count: number): Promise<void> {
  await pool.query(
    `INSERT INTO watchlist_entries (agency, search_terms, state, tcv, reason, competitor, priority, notes)
     SELECT 'seed-' || i, '[]'::jsonb, '', 0, '', 'seed-competitor', 'WATCH', ''
     FROM generate_series(1, $1::int) AS i`,
    [count],
  );
}

function csvImport(rows: { agency: string; priority: string; competitor: string }[]): FormData {
  // Date columns are omitted. The importer parses cells with cellDates enabled, and a
  // date-shaped CSV value becomes a Date whose default string is not a PostgreSQL date.
  const lines = ["Agency,State,TCV,Priority,Keywords,Competitor,Reason,Notes"];
  for (const row of rows) {
    lines.push(`${row.agency},VA,10.00,${row.priority},signature,${row.competitor},lost,note`);
  }
  const form = new FormData();
  form.append("file", new Blob([lines.join("\n")], { type: "text/csv" }), "watchlist.csv");
  return form;
}

function markersIn(text: string, markers: string[]): string[] {
  return markers.filter((value) => text.includes(value));
}

async function insertTaggedRows(): Promise<string[]> {
  const tags = Array.from({ length: MAX_PAGE_SIZE + 15 }, (_unused, index) => marker(index + 1));
  for (const tag of tags) {
    const created = await postEntry(tag);
    assert.equal(created.status, 201, created.text.slice(0, 200));
  }
  return tags;
}

async function assertPagesCover(
  path: string,
  markers: string[],
): Promise<void> {
  const seen = new Set<string>();
  const maxPages = Math.ceil(markers.length / MAX_PAGE_SIZE) + 2;
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await request(
      "GET",
      `${path}?page=${page}&pageSize=100000&limit=100000`,
      { cookie: signedInCookie },
    );
    assert.equal(response.status, 200, `${path} page ${page} failed: ${response.text.slice(0, 300)}`);
    const found = markersIn(response.text, markers);
    assert.ok(
      found.length <= MAX_PAGE_SIZE,
      `${path} page ${page} materialized ${found.length} records; the ceiling is ${MAX_PAGE_SIZE}. Body bytes=${response.text.length}`,
    );
    for (const value of found) {
      assert.ok(!seen.has(value), `${path} returned ${value} on more than one page`);
      seen.add(value);
    }
    if (found.length < MAX_PAGE_SIZE) break;
  }
  assert.deepEqual(
    [...seen].sort(),
    [...markers].sort(),
    `${path} pages did not cover every stored record exactly once`,
  );
}

describe("uncapped watchlist reads", () => {
  before(async () => {
    await pool.query(`
      DROP TABLE IF EXISTS alerts CASCADE;
      DROP TABLE IF EXISTS watchlist_entries CASCADE;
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
      );
      CREATE TABLE alerts (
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
    `);

    server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: SIGNED_IN_EMAIL }),
    });
    signedInCookie = cookieHeaderFrom(login);
    assert.equal(login.status, 200, `login did not start a session: ${login.status}`);

    const pending = await request("POST", "/api/watchlist", {
      cookie: signedInCookie,
      json: entryBody("before-sign-in"),
    });
    assert.equal(pending.status, 401, "a session that has not finished sign-in must not insert");
    assert.equal(await storedRowCount(), 0, "rejected sign-in inserted a watchlist row");

    await pool.query(
      `UPDATE session
       SET sess = (sess::jsonb || jsonb_build_object('userEmail', $1::text))::json`,
      [SIGNED_IN_EMAIL],
    );
    const user = await request("GET", "/api/auth/user", { cookie: signedInCookie });
    assert.equal(user.status, 200);
    assert.match(user.text, /"authenticated":true/);
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      if (!server) {
        resolve();
        return;
      }
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await pool.end();
  });

  beforeEach(async () => {
    await resetWatchlist();
  });

  test("anonymous and unsigned requests do not insert or receive the table", async () => {
    const posted = await request("POST", "/api/watchlist", { json: entryBody("anonymous") });
    const listed = await request("GET", "/api/watchlist");
    assert.equal(posted.status, 401);
    assert.equal(listed.status, 401);
    assert.equal(await storedRowCount(), 0);
  });

  test("a signed-in user cannot grow the watchlist past the storage cap one row at a time", async () => {
    for (let index = 1; index <= MAX_WATCHLIST_ROWS; index += 1) {
      const created = await postEntry(`cap-row-${index}`);
      assert.equal(created.status, 201, `row ${index} was rejected early: ${created.status} ${created.text}`);
    }
    assert.equal(await storedRowCount(), MAX_WATCHLIST_ROWS);

    const before = await storedRowCount();
    const overflow = await postEntry("cap-overflow");
    const after = await storedRowCount();
    assert.equal(after, before, "the overflowing POST inserted a row before refusing");
    assert.equal(
      overflow.status,
      409,
      `POST /api/watchlist past ${MAX_WATCHLIST_ROWS} rows returned ${overflow.status}: ${overflow.text.slice(0, 200)}`,
    );
  });

  test("concurrent creates cannot pass the storage cap between the check and the insert", async () => {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await resetWatchlist();
      await seedStoredRows(MAX_WATCHLIST_ROWS - 1);
      assert.equal(await storedRowCount(), MAX_WATCHLIST_ROWS - 1);

      const responses = await Promise.all(
        Array.from({ length: 25 }, (_unused, index) => postEntry(`race-${attempt}-${index}`)),
      );
      const created = responses.filter((response) => response.status === 201).length;
      const after = await storedRowCount();
      assert.equal(
        after,
        MAX_WATCHLIST_ROWS,
        `attempt ${attempt}: stored ${after} rows after 25 concurrent creates from ${MAX_WATCHLIST_ROWS - 1}`,
      );
      assert.equal(created, 1, `attempt ${attempt}: ${created} concurrent creates were accepted`);
      assert.ok(
        responses.every((response) => response.status === 201 || response.status === 409),
        `attempt ${attempt}: unexpected statuses ${responses.map((response) => response.status).join(",")}`,
      );
    }
  });

  test("a spreadsheet import cannot raise the stored row count past the cap", async () => {
    const first = await request("POST", "/api/watchlist/import", {
      cookie: signedInCookie,
      form: csvImport(
        Array.from({ length: 60 }, (_unused, index) => ({
          agency: `import-a-${index}`,
          priority: "WATCH",
          competitor: "Adobe",
        })),
      ),
    });
    assert.equal(first.status, 200, `an import under the cap was rejected: ${first.status} ${first.text.slice(0, 300)}`);
    assert.equal(await storedRowCount(), 60);

    const before = await storedRowCount();
    const second = await request("POST", "/api/watchlist/import", {
      cookie: signedInCookie,
      form: csvImport(
        Array.from({ length: 60 }, (_unused, index) => ({
          agency: `import-b-${index}`,
          priority: "WATCH",
          competitor: "Adobe",
        })),
      ),
    });
    const after = await storedRowCount();
    assert.equal(after, before, "an import that does not fit inserted rows before refusing");
    assert.equal(second.status, 409, `second import returned ${second.status}: ${second.text.slice(0, 200)}`);
  });

  test("one 500-row spreadsheet is rejected entirely when it does not fit", async () => {
    const response = await request("POST", "/api/watchlist/import", {
      cookie: signedInCookie,
      form: csvImport(
        Array.from({ length: 500 }, (_unused, index) => ({
          agency: `bulk-${index}`,
          priority: `P-${index}`,
          competitor: `C-${index}`,
        })),
      ),
    });
    assert.equal(await storedRowCount(), 0, "the 500-row import inserted rows before refusing");
    assert.equal(response.status, 409, `500-row import returned ${response.status}`);
  });

  test("GET /api/watchlist returns one bounded page and does not materialize every row", async () => {
    const rowCount = MAX_PAGE_SIZE + 15;
    const notes = "N".repeat(8192);
    const tags = Array.from({ length: rowCount }, (_unused, index) => marker(index + 1));
    for (const tag of tags) {
      const created = await postEntry(tag, notes);
      assert.equal(created.status, 201, created.text.slice(0, 200));
    }

    const listed = await request("GET", "/api/watchlist", { cookie: signedInCookie });
    assert.equal(listed.status, 200, listed.text.slice(0, 200));
    const found = markersIn(listed.text, tags);
    const byteBudget = MAX_PAGE_SIZE * (notes.length + 1500);
    assert.ok(
      found.length <= MAX_PAGE_SIZE,
      `GET /api/watchlist returned ${found.length} of ${rowCount} rows in one response (${listed.text.length} bytes)`,
    );
    assert.ok(
      listed.text.length <= byteBudget,
      `GET /api/watchlist body is ${listed.text.length} bytes; a page of ${MAX_PAGE_SIZE} rows stays within ${byteBudget}`,
    );

    await assertPagesCover("/api/watchlist", tags);
  });

  test("GET /api/analytics/rebid-timeline is paged", async () => {
    await assertPagesCover("/api/analytics/rebid-timeline", await insertTaggedRows());
  });

  test("GET /api/analytics/win-back-readiness is paged", async () => {
    await assertPagesCover("/api/analytics/win-back-readiness", await insertTaggedRows());
  });

  test("GET /api/analytics/tcv-by-priority stays bounded when every priority is unique", async () => {
    await assertPagesCover("/api/analytics/tcv-by-priority", await insertTaggedRows());
  });

  test("GET /api/analytics/competitor-breakdown stays bounded when every competitor is unique", async () => {
    await assertPagesCover("/api/analytics/competitor-breakdown", await insertTaggedRows());
  });
});
