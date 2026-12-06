import { describe, it, expect, afterEach } from "bun:test";
import { act } from "react";
import React from "react";
import { vi } from "#test/vi";
import { setupDom, mount, click, flush } from "#test/dom";

setupDom("http://localhost:20128/dashboard/providers/claude");

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

const statusResponse = (payload) => () =>
  Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });

const loadCard = () => import("../../src/web/pages/dashboard/providers/[id]/ClaudeAgentCard.js");

describe("ClaudeAgentCard", () => {
  it("shows the installed runtime, versions and the install.log tail, and Reinstall posts force", async () => {
    const posts = [];
    globalThis.fetch = (url, init) => {
      if (String(url) === "/api/claude-agent/install") {
        posts.push(JSON.parse(init.body));
        return statusResponse({ installed: true, sdkVersion: "0.3.337", claudeVersion: "2.1.337", installing: false, logTail: "line one\nline two" })();
      }
      return statusResponse({
        installed: true,
        sdkVersion: "0.3.337",
        claudePath: "/x/claude",
        claudeVersion: "2.1.337",
        installing: false,
        logTail: "line one\nline two",
      })();
    };

    const { default: ClaudeAgentCard } = await loadCard();
    const { container, unmount } = await mount(React.createElement(ClaudeAgentCard), { settle: true });

    expect(container.textContent).toContain("Installed");
    expect(container.textContent).toContain("SDK v0.3.337");
    expect(container.textContent).toContain("claude 2.1.337");
    expect(container.textContent).toContain("line one\nline two");

    const button = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("Reinstall"));
    expect(button).toBeDefined();
    await click(button);
    await flush();
    expect(posts).toEqual([{ force: true }]);

    await unmount();
  });

  it("offers Install when the runtime is missing and shows no versions", async () => {
    const posts = [];
    globalThis.fetch = (url, init) => {
      if (String(url) === "/api/claude-agent/install") posts.push(JSON.parse(init.body));
      return statusResponse({ installed: false, sdkVersion: null, claudePath: null, claudeVersion: null, installing: false, logTail: "" })();
    };

    const { default: ClaudeAgentCard } = await loadCard();
    const { container, unmount } = await mount(React.createElement(ClaudeAgentCard), { settle: true });

    expect(container.textContent).toContain("Not installed");
    expect(container.textContent).not.toContain("SDK v");
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("Install"));
    expect(button.textContent).not.toContain("Reinstall");
    await click(button);
    await flush();
    expect(posts).toEqual([{ force: true }]);

    await unmount();
  });

  it("shows the installing view and polls while the server installs", async () => {
    vi.useFakeTimers();
    let statusCalls = 0;
    globalThis.fetch = () => {
      statusCalls += 1;
      return statusResponse({ installed: false, sdkVersion: null, claudePath: null, claudeVersion: null, installing: true, logTail: "" })();
    };

    const { default: ClaudeAgentCard } = await loadCard();
    const { container, unmount } = await mount(React.createElement(ClaudeAgentCard));

    expect(container.textContent).toContain("Installing…");
    expect(statusCalls).toBe(1);

    act(() => { vi.advanceTimersByTime(3000); });
    expect(statusCalls).toBe(2);

    await unmount();
  });

  it("keeps the card and shows an error when the status fetch fails", async () => {
    globalThis.fetch = () => Promise.reject(new Error("boom"));

    const { default: ClaudeAgentCard } = await loadCard();
    const { container, unmount } = await mount(React.createElement(ClaudeAgentCard), { settle: true });

    expect(container.textContent).toContain("Claude Code runtime");
    expect(container.textContent).toContain("Runtime status unavailable");

    await unmount();
  });

  it("recovers by polling after a failed status fetch", async () => {
    vi.useFakeTimers();
    let fail = true;
    let statusCalls = 0;
    globalThis.fetch = () => {
      statusCalls += 1;
      if (fail) return Promise.reject(new Error("boom"));
      return statusResponse({ installed: true, sdkVersion: "0.3.337", claudePath: "/x/claude", claudeVersion: "2.1.337", installing: false, logTail: "" })();
    };

    const { default: ClaudeAgentCard } = await loadCard();
    const { container, unmount } = await mount(React.createElement(ClaudeAgentCard));

    expect(container.textContent).toContain("Runtime status unavailable");
    expect(statusCalls).toBe(1);

    fail = false;
    act(() => { vi.advanceTimersByTime(3000); });
    expect(statusCalls).toBe(2);
    expect(container.textContent).toContain("Installed");
    expect(container.textContent).not.toContain("Runtime status unavailable");

    await unmount();
  });
});