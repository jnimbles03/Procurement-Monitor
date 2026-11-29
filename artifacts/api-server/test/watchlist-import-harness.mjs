import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import express from "express";
import * as XLSX from "xlsx";
import { requireAuth } from "../src/middlewares/requireAuth.ts";
import { insertedRowCount, resetInserts } from "./support/db-mock.mjs";
import {
  declaredSizeZip,
  decoyThenDeclaredZip,
  undeclaredExpansionZip,
} from "./support/zip-fixture.mjs";

const MAX_INFLATED_BYTES = 20 * 1024 * 1024;
const OVER_LIMIT_BYTES = 48 * 1024 * 1024;
const UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const XLS_MIME = "application/vnd.ms-excel";
const CSV_MIME = "text/csv";

function sample() {
  const status = fs.readFileSync("/proc/self/status", "utf8");
  const match = status.match(/^VmHWM:\s+(\d+)\s+kB$/m);
  if (!match) throw new Error("VmHWM missing from /proc/self/status");
  return {
    hwm: Number(match[1]) * 1024,
    rss: process.memoryUsage().rss,
  };
}

const dbMockUrl = new URL("./support/db-mock.mjs", import.meta.url).href;
const routeBundle = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "node_modules",
  ".cache",
  "watchlist-import-route.mjs",
);
let importRouterPromise;

function loadImportRouter() {
  importRouterPromise ??= build({
    entryPoints: [new URL("../src/routes/import.ts", import.meta.url).pathname],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: routeBundle,
    // The product bundles this route with esbuild (artifacts/api-server/build.mjs).
    // Aliasing the database keeps Postgres out of the test; express, multer, and
    // xlsx stay external so the request hits the installed packages.
    external: ["express", "multer", "xlsx"],
    plugins: [
      {
        name: "db-mock",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^@workspace\/db$/ }, () => ({
            path: dbMockUrl,
            external: true,
          }));
        },
      },
    ],
  }).then(() => import(pathToFileURL(routeBundle).href));
  return importRouterPromise;
}

function buildApp(authenticated, importRouter) {
  const app = express();
  app.use((req, _res, next) => {
    req.log = {
      error(obj) {
        const message = obj?.err?.message ?? obj?.err ?? "";
        console.error(`route-error: ${message}`);
      },
      info() {},
      warn() {},
    };
    req.session = authenticated ? { userEmail: "analyst@docusign.com" } : {};
    next();
  });
  // Same order as artifacts/api-server/src/routes/index.ts: auth, then import.
  app.use("/api", requireAuth);
  app.use("/api", importRouter);
  return app;
}

async function postFile(authenticated, buffer, filename, contentType) {
  if (buffer.length >= UPLOAD_LIMIT_BYTES) {
    throw new Error(`fixture is ${buffer.length} bytes, which would trip the compressed upload limit`);
  }
  resetInserts();
  const { default: importRouter } = await loadImportRouter();
  const app = buildApp(authenticated, importRouter);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = server.address();
  if (global.gc) global.gc();
  const before = sample();
  const insertsBefore = insertedRowCount();
  let status = 0;
  let bodyText = "";
  try {
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: contentType }), filename);
    const response = await fetch(`http://127.0.0.1:${port}/api/watchlist/import`, {
      method: "POST",
      body: form,
    });
    status = response.status;
    bodyText = await response.text();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const after = sample();
  return {
    status,
    bodyText,
    inserts: insertedRowCount() - insertsBefore,
    rssDelta: after.rss - before.rss,
    hwmDelta: after.hwm - before.hwm,
  };
}

function memoryGrowth(result) {
  return Math.max(result.rssDelta, result.hwmDelta, 0);
}

function rejectionReport(result, label) {
  let error = "";
  try {
    error = JSON.parse(result.bodyText).error ?? "";
  } catch {
    error = result.bodyText.slice(0, 200);
  }
  const growth = memoryGrowth(result);
  const rejected = result.status === 400 || result.status === 413 || result.status === 422;
  const parsedWorkbook =
    error === "No valid rows found. Ensure the file has an 'Agency' column." ||
    error === "Excel file is empty or has no sheets";
  const bounded = growth < MAX_INFLATED_BYTES;
  const noInsert = result.inserts === 0;
  return {
    ok: rejected && !parsedWorkbook && bounded && noInsert,
    label,
    status: result.status,
    error,
    inserts: result.inserts,
    rssDelta: result.rssDelta,
    hwmDelta: result.hwmDelta,
    growth,
    limit: MAX_INFLATED_BYTES,
  };
}

function acceptanceReport(result, label) {
  let imported = null;
  try {
    imported = JSON.parse(result.bodyText).imported ?? null;
  } catch {
    imported = null;
  }
  return {
    ok: result.status === 200 && imported === 1 && result.inserts === 1 && memoryGrowth(result) < MAX_INFLATED_BYTES,
    label,
    status: result.status,
    imported,
    inserts: result.inserts,
    rssDelta: result.rssDelta,
    hwmDelta: result.hwmDelta,
    growth: memoryGrowth(result),
    body: result.bodyText.slice(0, 300),
  };
}

function workbookBuffer(bookType, wide) {
  const header = ["Agency", "State", "Notes"];
  const row = ["Harbor Department", "CA", "pier"];
  if (wide) {
    for (let i = 0; i < 40; i += 1) {
      header.push(`Extra${i}`);
      row.push("x".repeat(30000));
    }
  }
  const sheet = XLSX.utils.aoa_to_sheet([header, row]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Watchlist");
  return XLSX.write(book, { type: "buffer", bookType });
}

const cases = {
  async "declared-xlsx"() {
    const zip = declaredSizeZip(OVER_LIMIT_BYTES);
    return rejectionReport(await postFile(true, zip, "watchlist.xlsx", XLSX_MIME), "declared-xlsx");
  },
  async "declared-xls"() {
    const zip = declaredSizeZip(OVER_LIMIT_BYTES);
    return rejectionReport(await postFile(true, zip, "watchlist.xls", XLS_MIME), "declared-xls");
  },
  async "declared-csv"() {
    const zip = declaredSizeZip(OVER_LIMIT_BYTES);
    return rejectionReport(await postFile(true, zip, "watchlist.csv", CSV_MIME), "declared-csv");
  },
  async "declared-mime-only"() {
    const zip = declaredSizeZip(OVER_LIMIT_BYTES);
    return rejectionReport(
      await postFile(true, zip, "notes.txt", XLSX_MIME),
      "declared-mime-only",
    );
  },
  async "decoy-then-declared"() {
    const zip = decoyThenDeclaredZip(OVER_LIMIT_BYTES);
    return rejectionReport(await postFile(true, zip, "watchlist.xlsx", XLSX_MIME), "decoy-then-declared");
  },
  async "undeclared-expansion"() {
    const zip = undeclaredExpansionZip(OVER_LIMIT_BYTES);
    return rejectionReport(await postFile(true, zip, "watchlist.xlsx", XLSX_MIME), "undeclared-expansion");
  },
  async "benign-xlsx"() {
    return acceptanceReport(await postFile(true, workbookBuffer("xlsx", true), "watchlist.xlsx", XLSX_MIME), "benign-xlsx");
  },
  async "benign-xls"() {
    return acceptanceReport(await postFile(true, workbookBuffer("xls", false), "watchlist.xls", XLS_MIME), "benign-xls");
  },
  async "benign-csv"() {
    const csv = Buffer.from("Agency,State,Notes\nHarbor Department,CA,pier\n");
    return acceptanceReport(await postFile(true, csv, "watchlist.csv", CSV_MIME), "benign-csv");
  },
  async "unauthenticated-declared"() {
    const zip = declaredSizeZip(OVER_LIMIT_BYTES);
    const result = await postFile(false, zip, "watchlist.xlsx", XLSX_MIME);
    const growth = memoryGrowth(result);
    return {
      ok: result.status === 401 && result.inserts === 0 && growth < MAX_INFLATED_BYTES,
      label: "unauthenticated-declared",
      status: result.status,
      inserts: result.inserts,
      rssDelta: result.rssDelta,
      hwmDelta: result.hwmDelta,
      growth,
    };
  },
};

const caseName = process.argv[2];
const run = cases[caseName];
if (!run) {
  console.error(`unknown case ${caseName}`);
  process.exit(2);
}
const report = await run();
process.stdout.write(`${JSON.stringify(report)}\n`);
process.exit(report.ok ? 0 : 1);
