/**
 * Search terms on a watchlist row must be strings.
 *
 * Create and update currently persist numbers, nulls, and objects. The
 * scanner and the alert breakdown then call string methods on every term.
 * One bad row fails the scan, and the same row fails the match breakdown.
 *
 * These tests describe the fixed behavior. They fail while that row can be
 * saved or while a row that is already saved can fail a scan or a breakdown.
 *
 * Valid input stays valid: an array of strings, and a comma-separated string.
 * A bad row that is already stored must not fail scoring or the breakdown;
 * string terms on that row must still match.
 *
 * The daily scheduler calls runScan with keyword and NAICS search enabled
 * (services/scheduler.ts). The manual route calls the same function. Both
 * are covered here. Excel import coerces keywords with String(), and the
 * USA spending lookup copies terms into a request body without calling
 * string methods, so those paths are not part of this spec.
 *
 * Run from the repository root, against a migrated database:
 *
 *   DATABASE_URL=postgresql://127.0.0.1/procurement_test \
 *   NODE_ENV=production LOG_LEVEL=error \
 *   ./scripts/node_modules/.bin/tsx --test \
 *     artifacts/api-server/src/security/unvalidated-search-terms.test.ts
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type AddressInfo } from "node:net";
import express, { type Request, type Router } from "express";
import { Router as createRouter } from "express";
import axios from "axios";
import { eq } from "drizzle-orm";
import {
  alertsTable,
  configTable,
  db,
  scanLogsTable,
  watchlistEntriesTable,
} from "@workspace/db";
import { requireAuth } from "../middlewares/requireAuth";
import alertsRouter from "../routes/alerts";
import scanRouter from "../routes/scan";
import watchlistRouter from "../routes/watchlist";
import { runScan } from "../services/samScanner";

const TEXT_TERM = "electronic signature services";
const OPPORTUNITY_TITLE = "Electronic Signature Services modernization";
const NOTICE_ID = "fixture-notice-unvalidated-terms";
const PLACEHOLDER_SAM_KEY = "test-placeholder-sam-key";

const NUMBER_TERMS = [TEXT_TERM, 12];
const NULL_TERMS = [TEXT_TERM, null];
const OBJECT_TERMS = [TEXT_TERM, { nested: true }];
const ONLY_BAD_TERMS = [12, null, { nested: true }];

interface OpportunityFixture {
  noticeId: string;
  title: string;
  solicitationNumber: string;
  postedDate: string;
  responseDeadLine: string;
  fullParentPathName: string;
  organizationName: string;
  description: string;
  uiLink: string;
}

const OPPORTUNITY: OpportunityFixture = {
  noticeId: NOTICE_ID,
  title: OPPORTUNITY_TITLE,
  solicitationNumber: "SOL-FIXTURE-1",
  postedDate: "11/01/2026",
  responseDeadLine: "12/01/2026",
  fullParentPathName: "General Services Administration",
  organizationName: "GSA",
  description: "document and contract support",
  uiLink: "https://sam.gov/opp/fixture-notice-unvalidated-terms/view",
};

let restoreAdapter: (() => void) | undefined;

function createApiApp(userEmail: string | undefined): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.log = { error() {} } as unknown as Request["log"];
    const session = {} as Request["session"];
    if (userEmail !== undefined) {
      session.userEmail = userEmail;
    }
    req.session = session;
    next();
  });

  const api: Router = createRouter();
  api.use(requireAuth);
  api.use(watchlistRouter);
  api.use(alertsRouter);
  api.use(scanRouter);
  app.use("/api", api);
  return app;
}

async function listen(app: express.Express): Promise<{ base: string; close: () => Promise<void> }> {
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function send(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { status: response.status, json };
}

function entryBody(agency: string, searchTerms: unknown) {
  return {
    agency,
    searchTerms,
    state: "VA",
    tcv: "1000.00",
    reason: "monitor",
    competitor: "",
    priority: "WATCH",
    notes: "",
  };
}

async function resetDb(): Promise<void> {
  await db.delete(alertsTable);
  await db.delete(scanLogsTable);
  await db.delete(watchlistEntriesTable);
  await db.delete(configTable);
}

async function seedScanConfig(): Promise<void> {
  await db.insert(configTable).values([
    { key: "sam_api_key", value: PLACEHOLDER_SAM_KEY },
    { key: "search_keywords", value: JSON.stringify(["signature"]) },
    { key: "naics_codes", value: JSON.stringify([]) },
    { key: "match_threshold", value: "0.4" },
  ]);
}

async function rowsFor(agency: string) {
  return db
    .select()
    .from(watchlistEntriesTable)
    .where(eq(watchlistEntriesTable.agency, agency));
}

function installOpportunityFixture(): { calls: () => number } {
  const previous = axios.defaults.adapter;
  let calls = 0;
  axios.defaults.adapter = (async (config: { url?: string }) => {
    const url = String(config.url ?? "");
    if (!url.startsWith("https://api.sam.gov/")) {
      throw new Error(`blocked non-fixture request to ${url}`);
    }
    calls += 1;
    return {
      data: { opportunitiesData: [OPPORTUNITY], totalRecords: 1 },
      status: 200,
      statusText: "OK",
      headers: {},
      config,
    };
  }) as typeof axios.defaults.adapter;
  restoreAdapter = () => {
    axios.defaults.adapter = previous;
  };
  return { calls: () => calls };
}

async function insertRunningScan(): Promise<number> {
  const [scanLog] = await db
    .insert(scanLogsTable)
    .values({
      scanWindowDays: 30,
      status: "running",
      progressLog: "test",
      totalOpportunities: 0,
      totalAlerts: 0,
    })
    .returning();
  if (!scanLog) {
    throw new Error("failed to insert scan log");
  }
  return scanLog.id;
}

async function readScan(id: number) {
  const [log] = await db.select().from(scanLogsTable).where(eq(scanLogsTable.id, id));
  return log;
}

async function waitForScan(id: number) {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    const log = await readScan(id);
    if (log && log.status !== "running") {
      return log;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const log = await readScan(id);
  throw new Error(`scan ${id} stayed ${log?.status ?? "missing"}`);
}

function scanFailure(log: { status: string; errorMessage: string | null; progressLog: string } | undefined): string {
  return `status=${log?.status} error=${log?.errorMessage} progress=${log?.progressLog}`;
}

async function seedRowsTheScannerWillScore(): Promise<void> {
  await db.insert(watchlistEntriesTable).values([
    {
      agency: "Bad Only Agency",
      searchTerms: ONLY_BAD_TERMS as unknown as string[],
    },
    {
      agency: "Mixed Terms Agency",
      searchTerms: [TEXT_TERM, 12, null, { nested: true }] as unknown as string[],
    },
    {
      agency: "Text Only Agency",
      searchTerms: [TEXT_TERM],
    },
  ]);
}

async function assertStoredTermTypes(): Promise<void> {
  const [badOnly] = await rowsFor("Bad Only Agency");
  const [mixed] = await rowsFor("Mixed Terms Agency");
  assert.ok(badOnly);
  assert.ok(mixed);
  assert.equal(typeof badOnly.searchTerms[0], "number");
  assert.equal(badOnly.searchTerms[1], null);
  assert.equal(typeof badOnly.searchTerms[2], "object");
  assert.equal(mixed.searchTerms[0], TEXT_TERM);
  assert.equal(typeof mixed.searchTerms[1], "number");
  assert.equal(mixed.searchTerms[2], null);
  assert.deepEqual(mixed.searchTerms[3], { nested: true });
}

async function assertMatchingAlerts(): Promise<void> {
  const alerts = await db.select().from(alertsTable);
  const agencies = new Set(alerts.map((alert) => alert.watchlistAgency));
  assert.ok(
    agencies.has("Mixed Terms Agency"),
    `expected the string term on the mixed row to match; agencies=${[...agencies].join(",")}`,
  );
  assert.ok(
    agencies.has("Text Only Agency"),
    `expected the text-only row to match; agencies=${[...agencies].join(",")}`,
  );
  assert.equal(
    agencies.has("Bad Only Agency"),
    false,
    "a row with no string terms should not match the fixture opportunity",
  );
}

describe("unvalidated watchlist search terms", { concurrency: 1 }, () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => {
    restoreAdapter?.();
    restoreAdapter = undefined;
    delete process.env["SAM_API_KEY"];
  });

  test("an anonymous request cannot create a watchlist row", async () => {
    const app = createApiApp(undefined);
    const server = await listen(app);
    try {
      const response = await send(server.base, "POST", "/api/watchlist", entryBody("Anonymous Agency", NUMBER_TERMS));
      assert.equal(response.status, 401);
      assert.equal((await rowsFor("Anonymous Agency")).length, 0);
    } finally {
      await server.close();
    }
  });

  test("an array of strings is stored unchanged", async () => {
    const app = createApiApp("analyst@example.com");
    const server = await listen(app);
    try {
      const response = await send(
        server.base,
        "POST",
        "/api/watchlist",
        entryBody("Text Agency", [TEXT_TERM, "12"]),
      );
      assert.equal(response.status, 201);
      const [row] = await rowsFor("Text Agency");
      assert.ok(row);
      assert.deepEqual(row.searchTerms, [TEXT_TERM, "12"]);
    } finally {
      await server.close();
    }
  });

  test("a comma-separated string is stored as text terms", async () => {
    const app = createApiApp("analyst@example.com");
    const server = await listen(app);
    try {
      const response = await send(
        server.base,
        "POST",
        "/api/watchlist",
        entryBody("Comma Agency", `${TEXT_TERM}, records management`),
      );
      assert.equal(response.status, 201);
      const [row] = await rowsFor("Comma Agency");
      assert.ok(row);
      assert.deepEqual(row.searchTerms, [TEXT_TERM, "records management"]);
    } finally {
      await server.close();
    }
  });

  for (const [label, terms] of [
    ["a number", NUMBER_TERMS],
    ["null", NULL_TERMS],
    ["an object", OBJECT_TERMS],
  ] as const) {
    test(`creating a watchlist row rejects search terms that contain ${label}`, async () => {
      const agency = `Create ${label}`;
      const app = createApiApp("analyst@example.com");
      const server = await listen(app);
      try {
        const response = await send(server.base, "POST", "/api/watchlist", entryBody(agency, terms));
        assert.equal(response.status, 400);
        assert.equal((await rowsFor(agency)).length, 0);
      } finally {
        await server.close();
      }
    });

    test(`updating a watchlist row rejects search terms that contain ${label}`, async () => {
      const agency = `Update ${label}`;
      const app = createApiApp("analyst@example.com");
      const server = await listen(app);
      try {
        const created = await send(
          server.base,
          "POST",
          "/api/watchlist",
          entryBody(agency, [TEXT_TERM]),
        );
        assert.equal(created.status, 201);
        const createdBody = created.json as { id: number };
        const response = await send(
          server.base,
          "PUT",
          `/api/watchlist/${createdBody.id}`,
          entryBody(agency, terms),
        );
        assert.equal(response.status, 400);
        const [row] = await rowsFor(agency);
        assert.ok(row);
        assert.deepEqual(row.searchTerms, [TEXT_TERM]);
      } finally {
        await server.close();
      }
    });
  }

  test("a scan completes and matches string terms when every stored term is text", async () => {
    await seedScanConfig();
    await db.insert(watchlistEntriesTable).values({
      agency: "Text Only Agency",
      searchTerms: [TEXT_TERM],
    });
    const fixture = installOpportunityFixture();
    const scanId = await insertRunningScan();

    await runScan(scanId, 30, true, true);

    const log = await readScan(scanId);
    assert.equal(log?.status, "completed", scanFailure(log));
    assert.ok(fixture.calls() >= 1, "the scanner never loaded an opportunity");
    const alerts = await db.select().from(alertsTable);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.watchlistAgency, "Text Only Agency");
    assert.equal(alerts[0]?.noticeId, NOTICE_ID);
  });

  test("a stored non-string term does not fail keyword scoring for that row or any other row", async () => {
    await seedScanConfig();
    await seedRowsTheScannerWillScore();
    await assertStoredTermTypes();
    const fixture = installOpportunityFixture();
    const firstId = await insertRunningScan();

    await runScan(firstId, 30, true, true);

    const first = await readScan(firstId);
    assert.equal(first?.status, "completed", scanFailure(first));
    assert.ok(fixture.calls() >= 1, "the scanner never loaded an opportunity");
    await assertMatchingAlerts();

    const secondId = await insertRunningScan();
    await runScan(secondId, 30, true, true);
    const second = await readScan(secondId);
    assert.equal(second?.status, "completed", scanFailure(second));
  });

  test("a manual scan completes when a stored search term is not a string", async () => {
    await seedScanConfig();
    await seedRowsTheScannerWillScore();
    await assertStoredTermTypes();
    installOpportunityFixture();
    const app = createApiApp("analyst@example.com");
    const server = await listen(app);
    try {
      const response = await send(server.base, "POST", "/api/scan", {});
      assert.equal(response.status, 200);
      const body = response.json as { id: number; status: string };
      assert.equal(body.status, "running");
      const log = await waitForScan(body.id);
      assert.equal(log.status, "completed", scanFailure(log));
      await assertMatchingAlerts();
    } finally {
      await server.close();
    }
  });

  test("the match breakdown stays available for an alert tied to a non-string term", async () => {
    const [mixed] = await db
      .insert(watchlistEntriesTable)
      .values({
        agency: "Mixed Terms Agency",
        searchTerms: [TEXT_TERM, 12, null, { nested: true }] as unknown as string[],
      })
      .returning();
    assert.ok(mixed);
    assert.equal(typeof mixed.searchTerms[1], "number");
    const [badOnly] = await db
      .insert(watchlistEntriesTable)
      .values({
        agency: "Bad Only Agency",
        searchTerms: ONLY_BAD_TERMS as unknown as string[],
      })
      .returning();
    assert.ok(badOnly);

    const [mixedAlert] = await db
      .insert(alertsTable)
      .values({
        opportunityTitle: OPPORTUNITY_TITLE,
        agencyMatchId: mixed.id,
        watchlistAgency: mixed.agency,
        noticeId: "breakdown-mixed",
        matchScore: "1.0000",
      })
      .returning();
    const [badAlert] = await db
      .insert(alertsTable)
      .values({
        opportunityTitle: OPPORTUNITY_TITLE,
        agencyMatchId: badOnly.id,
        watchlistAgency: badOnly.agency,
        noticeId: "breakdown-bad-only",
        matchScore: "0.0000",
      })
      .returning();
    assert.ok(mixedAlert);
    assert.ok(badAlert);

    const app = createApiApp("analyst@example.com");
    const server = await listen(app);
    try {
      const mixedResponse = await send(server.base, "GET", `/api/alerts/${mixedAlert.id}/breakdown`);
      assert.equal(mixedResponse.status, 200, JSON.stringify(mixedResponse.json));
      const mixedBody = mixedResponse.json as {
        baseScore: number;
        termBreakdowns: { term: unknown; termScore: number }[];
      };
      assert.ok(Array.isArray(mixedBody.termBreakdowns));
      const matched = mixedBody.termBreakdowns.find((entry) => entry.term === TEXT_TERM);
      assert.ok(matched, "the string term must still be explained");
      assert.ok(matched.termScore > 0);
      assert.ok(mixedBody.baseScore > 0);

      const badResponse = await send(server.base, "GET", `/api/alerts/${badAlert.id}/breakdown`);
      assert.equal(badResponse.status, 200, JSON.stringify(badResponse.json));
      const badBody = badResponse.json as { termBreakdowns: unknown };
      assert.ok(Array.isArray(badBody.termBreakdowns));
    } finally {
      await server.close();
    }
  });

  test("replacing a bad row with text terms keeps later scans matching", async () => {
    await seedScanConfig();
    const [created] = await db
      .insert(watchlistEntriesTable)
      .values({
        agency: "Mixed Terms Agency",
        searchTerms: [TEXT_TERM, 12, null] as unknown as string[],
      })
      .returning();
    assert.ok(created);
    const app = createApiApp("analyst@example.com");
    const server = await listen(app);
    try {
      const updated = await send(
        server.base,
        "PUT",
        `/api/watchlist/${created.id}`,
        entryBody("Mixed Terms Agency", [TEXT_TERM]),
      );
      assert.equal(updated.status, 200);
      const [row] = await rowsFor("Mixed Terms Agency");
      assert.deepEqual(row?.searchTerms, [TEXT_TERM]);
    } finally {
      await server.close();
    }

    installOpportunityFixture();
    const scanId = await insertRunningScan();
    await runScan(scanId, 30, true, true);
    const log = await readScan(scanId);
    assert.equal(log?.status, "completed", scanFailure(log));
    const alerts = await db.select().from(alertsTable);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.watchlistAgency, "Mixed Terms Agency");
  });
});
