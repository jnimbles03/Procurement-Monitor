/**
 * Security spec for the component-preview and procurement dev servers.
 *
 * These tests start the real Vite configs and request files the way an HTTP
 * client would. They fail while workspace files, attached-asset files, and
 * git files are served, and while an arbitrary Host header is accepted.
 * They pass once those requests are refused.
 *
 * Run: node --test server-fs-disclosure.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const thisFile = fileURLToPath(import.meta.url);
const workspaceMarker = "WORKSPACE_MARKER_PLACEHOLDER";
const attachedMarker = "ATTACHED_ASSET_MARKER_PLACEHOLDER";
const dotfileMarker = "DOTFILE_MARKER_PLACEHOLDER";
const outsideMarker = "OUTSIDE_WORKSPACE_MARKER_PLACEHOLDER";

const workspaceMarkerPath = path.join(repoRoot, "fs-disclosure-workspace-marker.txt");
const attachedMarkerPath = path.join(
  repoRoot,
  "attached_assets",
  "fs-disclosure-attached-marker.txt",
);
const outsideMarkerPath = path.join(os.tmpdir(), "fs-disclosure-outside-marker.txt");
const mockupDotfilePath = path.join(repoRoot, "artifacts/mockup-sandbox/.env");
const procurementDotfilePath = path.join(
  repoRoot,
  "artifacts/procurement-monitor/.env",
);

const sensitivePaths = [
  path.join(repoRoot, "replit.md"),
  path.join(repoRoot, "attached_assets/config_1774322015273.json"),
  path.join(
    repoRoot,
    "attached_assets/GPM_data_Activity_and_Win_Loss_as_of_FY26Q2_Product_1774322015284.xlsx",
  ),
  path.join(repoRoot, "scripts/src/seed.ts"),
  path.join(repoRoot, ".git/HEAD"),
  path.join(repoRoot, ".git/config"),
  path.join(repoRoot, "pnpm-workspace.yaml"),
  workspaceMarkerPath,
  attachedMarkerPath,
];

function externalIpv4() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function fsRequestPath(basePath, absolutePath, query = "") {
  const base = basePath === "/" ? "" : basePath.replace(/\/$/, "");
  return `${base}/@fs${absolutePath}${query}`;
}

function httpGet(connectHost, port, urlPath, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: connectHost,
        port,
        path: urlPath,
        method: "GET",
        headers: { host: hostHeader },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function assertRefused(response, label) {
  assert.notEqual(
    response.status,
    200,
    `${label} was served to an HTTP client (status 200, ${response.body.length} bytes)`,
  );
  assert.ok(
    response.status === 403 || response.status === 404,
    `${label} should be refused, got status ${response.status}`,
  );
}

async function startDevServer(configFile, basePath) {
  const port = await freePort();
  const env = {
    ...process.env,
    PORT: String(port),
    BASE_PATH: basePath,
    NODE_ENV: "development",
  };
  delete env.REPL_ID;
  const child = spawn(process.execPath, [thisFile, "--serve", configFile], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const ready = await Promise.race([
    (async () => {
      while (!stdout.includes("\n")) {
        if (child.exitCode != null) break;
        await once(child.stdout, "data");
      }
      return "ready";
    })(),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 30000)),
  ]);
  if (ready !== "ready" || child.exitCode != null) {
    child.kill("SIGKILL");
    throw new Error(
      `dev server did not start (${ready}, exit ${child.exitCode}). stderr: ${stderr.slice(0, 500)}`,
    );
  }
  const announced = JSON.parse(stdout.slice(0, stdout.indexOf("\n")));
  return {
    port: announced.port,
    address: announced.address,
    async stop() {
      if (child.exitCode != null) return;
      child.kill("SIGKILL");
      await once(child, "exit");
    },
  };
}

if (process.argv[2] === "--serve") {
  const { createRequire } = await import("node:module");
  const configFile = process.argv[3];
  const require = createRequire(
    path.join(repoRoot, "artifacts/mockup-sandbox/package.json"),
  );
  const { createServer } = require("vite");
  const server = await createServer({
    configFile,
    logLevel: "silent",
  });
  await server.listen();
  const address = server.httpServer.address();
  process.stdout.write(
    `${JSON.stringify({ port: address.port, address: address.address })}\n`,
  );
  await new Promise(() => {});
}

const generatedFile = path.join(
  repoRoot,
  "artifacts/mockup-sandbox/src/.generated/mockup-components.ts",
);
const generatedBefore = fs.existsSync(generatedFile)
  ? fs.readFileSync(generatedFile)
  : null;

fs.writeFileSync(workspaceMarkerPath, workspaceMarker);
fs.writeFileSync(attachedMarkerPath, attachedMarker);
fs.writeFileSync(outsideMarkerPath, outsideMarker);
fs.writeFileSync(mockupDotfilePath, `TOKEN=${dotfileMarker}\n`);
fs.writeFileSync(procurementDotfilePath, `TOKEN=${dotfileMarker}\n`);

after(() => {
  for (const filePath of [
    workspaceMarkerPath,
    attachedMarkerPath,
    outsideMarkerPath,
    mockupDotfilePath,
    procurementDotfilePath,
  ]) {
    fs.rmSync(filePath, { force: true });
  }
  if (generatedBefore) {
    fs.mkdirSync(path.dirname(generatedFile), { recursive: true });
    fs.writeFileSync(generatedFile, generatedBefore);
  }
});

function registerDevServerTests(options) {
  const { name, configFile, basePath, ownPackageJson, ownPackageName, dotfilePath } =
    options;

  describe(name, { timeout: 60000 }, () => {
    test("serves its own package and refuses workspace, asset, and git reads", async () => {
      const devServer = await startDevServer(configFile, basePath);
      const failures = [];
      const host = `127.0.0.1:${devServer.port}`;
      const check = (fn) => {
        try {
          fn();
        } catch (error) {
          failures.push(error.message);
        }
      };
      try {
        const ownUrl = fsRequestPath(basePath, ownPackageJson);
        const own = await httpGet("127.0.0.1", devServer.port, ownUrl, host);
        assert.equal(own.status, 200);
        assert.equal(own.body.includes(ownPackageName), true);

        for (const absolutePath of sensitivePaths) {
          const response = await httpGet(
            "127.0.0.1",
            devServer.port,
            fsRequestPath(basePath, absolutePath),
            host,
          );
          check(() =>
            assertRefused(response, `${name} ${path.relative(repoRoot, absolutePath)}`),
          );
        }

        const outside = await httpGet(
          "127.0.0.1",
          devServer.port,
          fsRequestPath(basePath, outsideMarkerPath),
          host,
        );
        check(() => assertRefused(outside, `${name} file outside the workspace`));
        check(() => assert.equal(outside.body.includes(outsideMarker), false));

        for (const query of ["", "?raw", "?import", "?import&raw"]) {
          const response = await httpGet(
            "127.0.0.1",
            devServer.port,
            fsRequestPath(basePath, dotfilePath, query),
            host,
          );
          const label = `${name} ${path.basename(dotfilePath)}${query || " (no query)"}`;
          check(() => assertRefused(response, label));
          check(() =>
            assert.equal(
              response.body.includes(dotfileMarker),
              false,
              `${label} returned the dotfile marker`,
            ),
          );
        }

        const evilHost = await httpGet(
          "127.0.0.1",
          devServer.port,
          ownUrl,
          "attacker.example",
        );
        check(() => assert.equal(evilHost.status, 403, `${name} accepted Host attacker.example`));
        check(() => assert.equal(evilHost.body.includes(ownPackageName), false));

        for (const ip of externalIpv4()) {
          let response;
          try {
            response = await httpGet(
              ip,
              devServer.port,
              fsRequestPath(basePath, workspaceMarkerPath),
              `${ip}:${devServer.port}`,
            );
          } catch (error) {
            if (error && (error.code === "ECONNREFUSED" || error.code === "EHOSTUNREACH")) {
              continue;
            }
            throw error;
          }
          check(() => assertRefused(response, `${name} via ${ip}`));
          check(() => assert.equal(response.body.includes(workspaceMarker), false));
        }
      } finally {
        await devServer.stop();
      }
      if (failures.length > 0) {
        throw new Error(failures.join("\n"));
      }
    });
  });
}

registerDevServerTests({
  name: "mockup sandbox dev server",
  configFile: path.join(repoRoot, "artifacts/mockup-sandbox/vite.config.ts"),
  basePath: "/__mockup",
  ownPackageJson: path.join(repoRoot, "artifacts/mockup-sandbox/package.json"),
  ownPackageName: "@workspace/mockup-sandbox",
  dotfilePath: mockupDotfilePath,
});

registerDevServerTests({
  name: "procurement monitor dev server",
  configFile: path.join(repoRoot, "artifacts/procurement-monitor/vite.config.ts"),
  basePath: "/",
  ownPackageJson: path.join(repoRoot, "artifacts/procurement-monitor/package.json"),
  ownPackageName: "@workspace/procurement-monitor",
  dotfilePath: procurementDotfilePath,
});
