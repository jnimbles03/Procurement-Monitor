/**
 * Spec for unvalidated scan settings (search keywords, NAICS codes, and the
 * same kind of list stored for email recipients).
 *
 * These tests describe the safe behavior. They fail while the current code
 * stores whatever JSON was submitted and the scanner / alert breakdown then
 * assume the saved values are lists of text.
 *
 * Requires PostgreSQL and DATABASE_URL (defaults to a local trust database).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import axios from "axios";
import {
  alertsTable,
  configTable,
  db,
  pool,
  scanLogsTable,
} from "@workspace/db";
import { ALLOWED_DOMAIN } from "../src/lib/auth.ts";
import { runScan } from "../src/services/samScanner.ts";

const CONFIG_ERROR = {
  searchKeywords: "Invalid scan configuration: search keywords must be a list of non-empty text",
  naicsCodes: "Invalid scan configuration: NAICS codes must be a list of non-empty text",
} as const;

const FIELD_PATTERN: Record<string, RegExp> = {
  searchKeywords: /search[ _]?keywords/i,
  naicsCodes: /naics/i,
  emailRecipients: /email[ _]?recipients/i,
};

type ConfigBody = Record<string, unknown>;

function validConfig(overrides: ConfigBody = {}): ConfigBody {
  return {
    samApiKeyConfigured: true,
    scanWindowDays: 30,
    matchThreshold: 0.4,
    searchKeywords: ["electronic signature", "contract management"],
    naicsCodes: ["541511", "541512"],
    scheduleEnabled: false,
    scheduleTime: "07:00",
    emailEnabled: false,
    emailSmtpServer: "smtp.example.com",
    emailSmtpPort: 587,
    emailSenderEmail: "alerts@example.com",
    emailRecipients: ["team@example.com"],
    ...overrides,
  };
}

function challengeAnswer(): string {
  const src = readFileSync(new URL("../src/routes/auth.ts", import.meta.url), "utf8");
  const match = src.match(/answer:\s*"([^"]*)"/);
  if (!match?.[1]) {
    throw new Error("could not read the login challenge answer from the auth route");
  }
  return match[1];
}

function cookieHeader(response: Response, previous = ""): string {
  const parts = new Map<string, string>();
  for (const pair of previous.split(";").map((part) => part.trim()).filter(Boolean)) {
    const name = pair.split("=")[0];
    if (name) parts.set(name, pair);
  }
  for (const raw of response.headers.getSetCookie()) {
    const pair = raw.split(";")[0]?.trim();
    const name = pair?.split("=")[0];
    if (pair && name) parts.set(name, pair);
  }
  return [...parts.values()].join("; ");
}

describe("unvalidated scan settings", { concurrency: false }, () => {
  let server: Server;
  let baseUrl: string;
  let cookie = "";
  const outbound: string[] = [];
  let interceptorId = 0;

  async function request(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(cookie ? { cookie } : {}),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function signIn(): Promise<void> {
    cookie = "";
    const login = await request("POST", "/api/auth/login", {
      email: `analyst@${ALLOWED_DOMAIN}`,
    });
    cookie = cookieHeader(login);
    assert.equal(login.status, 200, await login.clone().text());
    const challenge = await request("POST", "/api/auth/challenge", {
      answer: challengeAnswer(),
    });
    cookie = cookieHeader(challenge, cookie);
    assert.equal(challenge.status, 200, await challenge.clone().text());
    const user = await request("GET", "/api/auth/user");
    const session = (await user.json()) as { authenticated?: boolean };
    assert.equal(session.authenticated, true);
  }

  async function plant(key: string, value: string): Promise<void> {
    await db
      .insert(configTable)
      .values({ key, value })
      .onConflictDoUpdate({
        target: configTable.key,
        set: { value, updatedAt: new Date() },
      });
  }

  async function savedValue(key: string): Promise<string | undefined> {
    const [row] = await db.select().from(configTable).where(eq(configTable.key, key));
    return row?.value;
  }

  async function finishScan(id: number): Promise<{ status: string; errorMessage: string | null; progressLog: string }> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const response = await request("GET", `/api/scan/${id}`);
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        status: string;
        errorMessage: string | null;
        progressLog: string;
      };
      if (body.status !== "running") return body;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`scan ${id} did not finish`);
  }

  before(async () => {
    interceptorId = axios.interceptors.request.use((config) => {
      outbound.push(`${config.method ?? "get"} ${config.url ?? ""}`);
      return Promise.reject(new Error("outbound HTTP blocked during test"));
    });
    const { default: app } = await import("../src/app.ts");
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
    await signIn();
  });

  after(async () => {
    axios.interceptors.request.eject(interceptorId);
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await pool.end();
  });

  test("signed-in user can save lists of non-empty text and read them back", async () => {
    const response = await request("PUT", "/api/config", validConfig());
    const body = (await response.json()) as ConfigBody;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.deepEqual(body.searchKeywords, ["electronic signature", "contract management"]);
    assert.deepEqual(body.naicsCodes, ["541511", "541512"]);
    assert.deepEqual(body.emailRecipients, ["team@example.com"]);

    const again = await request("GET", "/api/config");
    const stored = (await again.json()) as ConfigBody;
    assert.equal(again.status, 200);
    assert.deepEqual(stored.searchKeywords, ["electronic signature", "contract management"]);
    assert.deepEqual(stored.naicsCodes, ["541511", "541512"]);
    assert.deepEqual(stored.emailRecipients, ["team@example.com"]);
  });

  test("settings update rejects values that are not lists of non-empty text and does not save them", async () => {
    const baselineResponse = await request("PUT", "/api/config", validConfig());
    assert.equal(baselineResponse.status, 200, await baselineResponse.clone().text());
    const baseline = await baselineResponse.json();
    const keywordsBefore = await savedValue("search_keywords");
    const naicsBefore = await savedValue("naics_codes");
    const recipientsBefore = await savedValue("email_recipients");

    const cases: Array<{ field: string; value: unknown; label: string }> = [
      { field: "searchKeywords", value: { bad: true }, label: "plain object" },
      { field: "searchKeywords", value: { length: 1 }, label: "object with length" },
      { field: "searchKeywords", value: "electronic signature", label: "string" },
      { field: "searchKeywords", value: 42, label: "number" },
      { field: "searchKeywords", value: true, label: "boolean" },
      { field: "searchKeywords", value: [1, 2], label: "list of numbers" },
      { field: "searchKeywords", value: ["contract management", ""], label: "empty string" },
      { field: "searchKeywords", value: ["   "], label: "whitespace" },
      { field: "searchKeywords", value: ["contract management", 1], label: "mixed list" },
      { field: "naicsCodes", value: "541511", label: "string" },
      { field: "naicsCodes", value: [541511, 541512], label: "list of numbers" },
      { field: "naicsCodes", value: { 0: "541511" }, label: "plain object" },
      { field: "naicsCodes", value: ["541511", ""], label: "empty string" },
      { field: "emailRecipients", value: { team: "team@example.com" }, label: "plain object" },
      { field: "emailRecipients", value: "team@example.com", label: "string" },
      { field: "emailRecipients", value: [1], label: "list of numbers" },
    ];

    for (const entry of cases) {
      const response = await request("PUT", "/api/config", validConfig({ [entry.field]: entry.value }));
      const body: unknown = await response.json().catch(() => null);
      assert.equal(
        response.status,
        400,
        `${entry.field} ${entry.label} was accepted (${response.status}): ${JSON.stringify(body)}`,
      );
      assert.match(
        JSON.stringify(body),
        FIELD_PATTERN[entry.field] ?? /invalid/i,
        `${entry.field} ${entry.label} error did not name the field: ${JSON.stringify(body)}`,
      );

      const afterUpdate = await request("GET", "/api/config");
      assert.deepEqual(
        await afterUpdate.json(),
        baseline,
        `${entry.field} ${entry.label} changed stored settings before the request was refused`,
      );
      assert.equal(await savedValue("search_keywords"), keywordsBefore);
      assert.equal(await savedValue("naics_codes"), naicsBefore);
      assert.equal(await savedValue("email_recipients"), recipientsBefore);
    }
  });

  test("anonymous settings update is refused and does not replace stored lists", async () => {
    const saved = await request("PUT", "/api/config", validConfig());
    assert.equal(saved.status, 200, await saved.clone().text());
    const keywordsBefore = await savedValue("search_keywords");
    const previousCookie = cookie;
    cookie = "";
    const response = await request("PUT", "/api/config", validConfig({
      searchKeywords: { bad: true },
      naicsCodes: "541511",
    }));
    cookie = previousCookie;
    assert.equal(response.status, 401);
    assert.equal(await savedValue("search_keywords"), keywordsBefore);
  });

  test("a user-started scan fails closed when saved NAICS codes are a string", async () => {
    await plant("search_keywords", JSON.stringify(["electronic signature"]));
    await plant("naics_codes", JSON.stringify("541511"));
    outbound.length = 0;

    const started = await request("POST", "/api/scan", {
      scanWindowDays: 7,
      useKeywords: false,
      useNaics: true,
    });
    const created = (await started.json()) as { id: number };
    assert.equal(started.status, 200, JSON.stringify(created));
    const finished = await finishScan(created.id);

    assert.deepEqual(outbound, [], `scan reached the network: ${outbound.join(", ")}`);
    assert.equal(
      finished.status,
      "failed",
      `status=${finished.status} error=${finished.errorMessage}\n${finished.progressLog}`,
    );
    assert.equal(finished.errorMessage, CONFIG_ERROR.naicsCodes);

    outbound.length = 0;
    const again = await request("POST", "/api/scan", {
      scanWindowDays: 7,
      useKeywords: false,
      useNaics: true,
    });
    const second = (await again.json()) as { id: number };
    const secondFinished = await finishScan(second.id);
    assert.deepEqual(outbound, []);
    assert.equal(secondFinished.errorMessage, CONFIG_ERROR.naicsCodes);
  });

  const keywordCases: Array<{ value: unknown; label: string }> = [
    { value: { bad: true }, label: "plain object" },
    { value: { length: 1 }, label: "object with length" },
    { value: [1, 2, 3], label: "list of numbers" },
    { value: ["   "], label: "whitespace" },
    { value: "electronic signature", label: "string" },
  ];

  for (const entry of keywordCases) {
    test(`a scheduled scan fails closed when saved keywords are a ${entry.label}`, async () => {
      await plant("naics_codes", JSON.stringify(["541511"]));
      await plant("search_keywords", JSON.stringify(entry.value));
      const [log] = await db
        .insert(scanLogsTable)
        .values({
          scanWindowDays: 7,
          status: "running",
          progressLog: "scheduled",
          totalOpportunities: 0,
          totalAlerts: 0,
        })
        .returning();
      outbound.length = 0;
      await runScan(log.id, 7, true, false);
      const [finished] = await db.select().from(scanLogsTable).where(eq(scanLogsTable.id, log.id));
      assert.ok(finished);
      assert.deepEqual(
        outbound,
        [],
        `${entry.label} reached the network: ${outbound.join(", ")} status=${finished.status} error=${finished.errorMessage}\n${finished.progressLog}`,
      );
      assert.equal(
        finished.status,
        "failed",
        `${entry.label} status=${finished.status} error=${finished.errorMessage}\n${finished.progressLog}`,
      );
      assert.equal(finished.errorMessage, CONFIG_ERROR.searchKeywords, entry.label);
    });
  }

  test("a user-started scan fails closed when saved NAICS codes are a list of numbers", async () => {
    await plant("search_keywords", JSON.stringify(["electronic signature"]));
    await plant("naics_codes", JSON.stringify([541511, 541512]));
    outbound.length = 0;
    const started = await request("POST", "/api/scan", {
      scanWindowDays: 7,
      useKeywords: false,
      useNaics: true,
    });
    const created = (await started.json()) as { id: number };
    assert.equal(started.status, 200, JSON.stringify(created));
    const finished = await finishScan(created.id);
    assert.deepEqual(
      outbound,
      [],
      `numeric NAICS reached the network: ${outbound.join(", ")} status=${finished.status} error=${finished.errorMessage}\n${finished.progressLog}`,
    );
    assert.equal(finished.status, "failed", `${finished.status} ${finished.errorMessage}`);
    assert.equal(finished.errorMessage, CONFIG_ERROR.naicsCodes);
  });

  test("empty lists are valid and do not start a search", async () => {
    const response = await request("PUT", "/api/config", validConfig({
      searchKeywords: [],
      naicsCodes: [],
      emailRecipients: [],
    }));
    const body = (await response.json()) as ConfigBody;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.deepEqual(body.searchKeywords, []);
    assert.deepEqual(body.naicsCodes, []);
    assert.deepEqual(body.emailRecipients, []);

    const [log] = await db
      .insert(scanLogsTable)
      .values({
        scanWindowDays: 7,
        status: "running",
        progressLog: "empty",
        totalOpportunities: 0,
        totalAlerts: 0,
      })
      .returning();
    outbound.length = 0;
    await runScan(log.id, 7, true, true);
    const [finished] = await db.select().from(scanLogsTable).where(eq(scanLogsTable.id, log.id));
    assert.ok(finished);
    assert.equal(finished.status, "completed", `${finished.status} ${finished.errorMessage}\n${finished.progressLog}`);
    assert.equal(finished.errorMessage, null);
    assert.deepEqual(outbound, []);
  });

  test("a scan with lists of non-empty text searches those strings", async () => {
    await plant("search_keywords", JSON.stringify(["electronic signature"]));
    await plant("naics_codes", JSON.stringify(["541511"]));
    const [log] = await db
      .insert(scanLogsTable)
      .values({
        scanWindowDays: 7,
        status: "running",
        progressLog: "valid",
        totalOpportunities: 0,
        totalAlerts: 0,
      })
      .returning();
    outbound.length = 0;
    await runScan(log.id, 7, true, true);
    const [finished] = await db.select().from(scanLogsTable).where(eq(scanLogsTable.id, log.id));
    assert.ok(finished);
    assert.equal(finished.errorMessage, null, `${finished.status} ${finished.errorMessage}\n${finished.progressLog}`);
    assert.equal(finished.status, "completed");
    assert.match(finished.progressLog, /electronic signature/);
    assert.match(finished.progressLog, /541511/);
    assert.ok(outbound.length >= 2, `expected keyword and NAICS lookups, saw ${outbound.join(", ")}`);
  });

  test("alert breakdown treats non-text keyword lists as no global keywords", async () => {
    const [alert] = await db
      .insert(alertsTable)
      .values({
        source: "SAM.gov",
        opportunityTitle: "Contract management software",
        solicitationNumber: "S-1",
        postedDate: "",
        responseDeadline: "",
        url: "https://example.com/opp",
        matchScore: "0.5000",
        watchlistTcv: "0",
        watchlistPriority: "WATCH",
        watchlistAgency: "Example Agency",
        noticeId: "notice-settings-test",
        notes: "",
        timestamp: new Date(),
      })
      .returning();

    await plant("search_keywords", JSON.stringify(["contract"]));
    const matching = await request("GET", `/api/alerts/${alert.id}/breakdown`);
    const matchingBody = await matching.json();
    assert.equal(matching.status, 200, JSON.stringify(matchingBody));
    assert.equal(matchingBody.globalKeywordBonus, 0.2);
    assert.deepEqual(matchingBody.globalKeywordsMatched, ["contract"]);

  });

  for (const value of [{ bad: true }, [1, 2], "contract", 42]) {
    test(`alert breakdown ignores keywords saved as ${JSON.stringify(value)}`, async () => {
      const [alert] = await db
        .insert(alertsTable)
        .values({
          source: "SAM.gov",
          opportunityTitle: "Contract management software",
          solicitationNumber: "S-1",
          postedDate: "",
          responseDeadline: "",
          url: "https://example.com/opp",
          matchScore: "0.5000",
          watchlistTcv: "0",
          watchlistPriority: "WATCH",
          watchlistAgency: "Example Agency",
          noticeId: `notice-${JSON.stringify(value)}`,
          notes: "",
          timestamp: new Date(),
        })
        .returning();
      await plant("search_keywords", JSON.stringify(value));
      const response = await request("GET", `/api/alerts/${alert.id}/breakdown`);
      const body: unknown = await response.json().catch(() => null);
      assert.equal(
        response.status,
        200,
        `breakdown failed for ${JSON.stringify(value)}: ${response.status} ${JSON.stringify(body)}`,
      );
      const parsed = body as { globalKeywordBonus: number; globalKeywordsMatched: unknown[] };
      assert.equal(parsed.globalKeywordBonus, 0);
      assert.deepEqual(parsed.globalKeywordsMatched, []);
    });
  }
});
