/**
 * The settings screen joins search keywords, NAICS codes, and email
 * recipients into textarea lines. A saved value that is not a list makes
 * that render throw, so the page cannot be used to replace the bad value.
 *
 * These tests fail while that throw is still the page's behavior.
 */
import assert from "node:assert/strict";
import { Component, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { JSDOM } from "jsdom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { after, before, describe, test } from "node:test";
import { createServer, type ViteDevServer } from "vite";

process.env.PORT ??= "5173";
process.env.BASE_PATH ??= "/";
process.env.NODE_ENV ??= "test";

type SettingsModule = { default: () => ReactNode };

const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
  url: "http://127.0.0.1/",
});

function installGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  });
}

function installDom(): void {
  const { window } = dom;
  installGlobal("window", window);
  installGlobal("document", window.document);
  installGlobal("HTMLElement", window.HTMLElement);
  installGlobal("Node", window.Node);
  installGlobal("Element", window.Element);
  installGlobal("SVGElement", window.SVGElement);
  installGlobal("DocumentFragment", window.DocumentFragment);
  installGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  installGlobal("MutationObserver", window.MutationObserver);
  installGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.requestAnimationFrame = (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0);
  window.cancelAnimationFrame = (handle: number) => window.clearTimeout(handle);
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  })) as unknown as typeof window.matchMedia;
}

installDom();

function ErrorBoundary({ children, onError }: { children: ReactNode; onError: (error: Error) => void }) {
  return createElement(Boundary, { onError }, children);
}

class Boundary extends Component<{ children: ReactNode; onError: (error: Error) => void }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    this.props.onError(error);
  }

  render() {
    if (this.state.error) {
      return createElement("div", { "data-testid": "settings-crashed" }, this.state.error.message);
    }
    return this.props.children;
  }
}

const baseConfig = {
  samApiKeyConfigured: false,
  scanWindowDays: 30,
  matchThreshold: 0.4,
  searchKeywords: ["electronic signature"],
  naicsCodes: ["541511"],
  scheduleEnabled: false,
  scheduleTime: "07:00",
  emailEnabled: true,
  emailSmtpServer: "smtp.example.com",
  emailSmtpPort: 587,
  emailSenderEmail: "alerts@example.com",
  emailRecipients: ["team@example.com"],
};

describe("settings page lists", { concurrency: false }, () => {
  let vite: ViteDevServer;
  let Settings: SettingsModule["default"];

  before(async () => {
    vite = await createServer({
      configFile: new URL("../vite.config.ts", import.meta.url).pathname,
      server: { middlewareMode: true },
      appType: "custom",
      logLevel: "error",
    });
    const loaded = (await vite.ssrLoadModule("/src/pages/settings.tsx")) as SettingsModule;
    Settings = loaded.default;
  });

  after(async () => {
    await vite.close();
  });

  async function renderSettings(config: Record<string, unknown>): Promise<{ root: Root; error: Error | null }> {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["/api/config"], config);
    const location = memoryLocation({ path: "/settings", static: true });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    container.innerHTML = "";
    const root = createRoot(container);
    let error: Error | null = null;
    await act(async () => {
      root.render(
        createElement(
          ErrorBoundary,
          { onError: (caught) => { error = caught; } },
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Router, { hook: location.hook }, createElement(Settings)),
          ),
        ),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return { root, error };
  }

  async function expectEditable(config: Record<string, unknown>, label: string): Promise<void> {
    const { root, error } = await renderSettings(config);
    try {
      assert.equal(
        error,
        null,
        `settings crashed while rendering ${label}: ${error instanceof Error ? error.message : String(error)}`,
      );
      const crashed = document.querySelector("[data-testid=settings-crashed]");
      assert.equal(crashed, null, crashed?.textContent ?? "");
      const labels = [...document.querySelectorAll("label")].map((node) => node.textContent?.trim());
      assert.ok(labels.includes(label), `missing ${label} in ${labels.join(", ")}`);
      const field = [...document.querySelectorAll("label")].find((node) => node.textContent?.includes(label));
      const textarea = field?.parentElement?.querySelector("textarea");
      assert.ok(textarea, `${label} has no textarea to replace the saved value`);
      assert.equal(typeof textarea.value, "string");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  }

  test("a plain object of search keywords still leaves the keywords field editable", async () => {
    await expectEditable(
      { ...baseConfig, searchKeywords: { bad: true } },
      "Global Keywords",
    );
  });

  test("a string of NAICS codes still leaves the NAICS field editable", async () => {
    await expectEditable(
      { ...baseConfig, naicsCodes: "541511" },
      "Global NAICS Codes",
    );
  });

  test("a non-list of email recipients still leaves the recipients field editable", async () => {
    await expectEditable(
      { ...baseConfig, emailEnabled: true, emailRecipients: { team: "team@example.com" } },
      "Recipients (one per line)",
    );
  });

  test("lists of text still render as lines", async () => {
    const { root, error } = await renderSettings(baseConfig);
    try {
      assert.equal(error, null, error?.message);
      const keywords = [...document.querySelectorAll("label")].find((node) => node.textContent?.includes("Global Keywords"));
      const textarea = keywords?.parentElement?.querySelector("textarea");
      assert.equal(textarea?.value, "electronic signature");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
