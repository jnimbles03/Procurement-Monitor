import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

// Spec for the watchlist import decompression bug.
//
// A signed-in user POSTs multipart field "file" to /api/watchlist/import.
// Multer keeps the compressed bytes, capped at 10 MiB. The route then parses
// those bytes with XLSX.read. These tests require the route to reject a
// workbook whose zip entries declare more than 20 MiB uncompressed, or whose
// deflate streams expand past 20 MiB, before it keeps that inflated output
// and before it inserts watchlist rows.
//
// A later fix should make every case report ok: true. The cases below fail
// while the route inflates the upload inside the API process.

const here = path.dirname(fileURLToPath(import.meta.url));
const harness = path.join(here, "watchlist-import-harness.mjs");

const cases = [
  "declared-xlsx",
  "declared-xls",
  "declared-csv",
  "declared-mime-only",
  "decoy-then-declared",
  "undeclared-expansion",
  "benign-xlsx",
  "benign-xls",
  "benign-csv",
  "unauthenticated-declared",
];

function runCase(caseName) {
  return spawnSync(
    process.execPath,
    [
      "--expose-gc",
      "--experimental-strip-types",
      harness,
      caseName,
    ],
    {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      cwd: path.join(here, ".."),
    },
  );
}

describe("watchlist import decompression", { concurrency: 1 }, () => {
  for (const caseName of cases) {
    test(caseName, () => {
      const child = runCase(caseName);
      const output = `${child.stdout ?? ""}\n${child.stderr ?? ""}`;
      assert.equal(
        child.status,
        0,
        `${caseName} exited ${child.status} signal ${child.signal}: ${output}`,
      );
      const report = JSON.parse(child.stdout);
      assert.equal(report.ok, true, JSON.stringify(report));
    });
  }
});
