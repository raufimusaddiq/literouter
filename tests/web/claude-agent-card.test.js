import { describe, it, expect, afterEach } from "bun:test";
import { act } from "react";
import React from "react";
import { vi } from "#test/vi";
import { setupDom, mount, click, flush } from "#test/dom";

setupDom("http://localhost:20128/dashboard/providers/claude");

const originalFetch = globalThis.fetch;
let unmountCard = null;
let fakeTimers = false;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (fakeTimers) await act(async () => { vi.runOnlyPendingTimers(); });
  if (unmountCard) {
    const unmount = unmountCard;
    unmountCard = null;
    await unmount();
  }
  if (fakeTimers) {
    vi.useRealTimers();
    fakeTimers = false;
  }
});

const statusResponse = (payload) => () =>
  Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });

const loadCard = () => import("../../src/web/pages/dashboard/providers/[id]/ClaudeAgentCard.js");

const mountCard = async (settle = true) => {
  const { default: ClaudeAgentCard } = await loadCard();
  const mounted = await mount(React.createElement(ClaudeAgentCard), { settle });
  unmountCard = mounted.unmount;
  await act(async () => {});
  return mounted;
};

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

    const { container } = await mountCard();

    expect(container.textContent).toContain("Installed");
    expect(container.textContent).toContain("SDK v0.3.337");
    expect(container.textContent).toContain("claude 2.1.337");
    expect(container.textContent).toContain("line one\nline two");

    const button = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("Reinstall"));
    expect(button).toBeDefined();
    await click(button);
    await flush();
    expect(posts).toEqual([{ force: true }]);
  });

  it("offers Install when the runtime is missing and shows no versions", async () => {
    const posts = [];
    globalThis.fetch = (url, init) => {
      if (String(url) === "/api/claude-agent/install") posts.push(JSON.parse(init.body));
      return statusResponse({ installed: false, sdkVersion: null, claudePath: null, claudeVersion: null, installing: false, logTail: "" })();
    };

    const { container } = await mountCard();

    expect(container.textContent).toContain("Not installed");
    expect(container.textContent).not.toContain("SDK v");
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("Install"));
    expect(button.textContent).not.toContain("Reinstall");
    await click(button);
    await flush();
    expect(posts).toEqual([{ force: true }]);
  });

  it("offers Update to the newest version, labelled untested above the tested range", async () => {
    const posts = [];
    globalThis.fetch = (url, init) => {
      if (String(url) === "/api/claude-agent/install") {
        posts.push(JSON.parse(init.body));
        return statusResponse({ installed: true, sdkVersion: "0.3.400", claudePath: "/x/claude", claudeVersion: "2.1.400", installing: false, logTail: "" })();
      }
      return statusResponse({
        installed: true,
        sdkVersion: "0.3.337",
        claudePath: "/x/claude",
        claudeVersion: "2.1.337",
        chosenVersion: "0.3.337",
        tested: { lowest: "0.3.337", highest: "0.3.337" },
        latest: "0.3.400",
        claudeCodeVersion: "2.1.400",
        updateAvailable: true,
        latestUntested: true,
        installing: false,
        logTail: "",
      })();
    };

    const { container } = await mountCard();

    expect(container.textContent).toContain("latest v0.3.400");
    expect(container.textContent).toContain("untested");

    const button = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("Update"));
    expect(button).toBeDefined();
    await click(button);
    await flush();
    expect(posts).toEqual([{ version: "0.3.400" }]);
  });

  it("rolls back to the tested pin when the chosen version moved past it", async () => {
    const posts = [];
    globalThis.fetch = (url, init) => {
      if (String(url) === "/api/claude-agent/install") {
        posts.push(JSON.parse(init.body));
        return statusResponse({ installed: true, sdkVersion: "0.3.337", claudePath: "/x/claude", claudeVersion: "2.1.337", installing: false, logTail: "" })();
      }
      return statusResponse({
        installed: true,
        sdkVersion: "0.3.400",
        claudePath: "/x/claude",
        claudeVersion: "2.1.400",
        chosenVersion: "0.3.400",
        tested: { lowest: "0.3.337", highest: "0.3.337" },
        latest: "0.3.400",
        claudeCodeVersion: "2.1.400",
        updateAvailable: false,
        latestUntested: true,
        installing: false,
        logTail: "",
      })();
    };

    const { container } = await mountCard();

    const button = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("Roll back"));
    expect(button).toBeDefined();
    await click(button);
    await flush();
    expect(posts).toEqual([{ version: "0.3.337" }]);
  });

  it("shows the installing view and polls while the server installs", async () => {
    vi.useFakeTimers();
    fakeTimers = true;
    let statusCalls = 0;
    globalThis.fetch = () => {
      statusCalls += 1;
      return statusResponse({ installed: false, sdkVersion: null, claudePath: null, claudeVersion: null, installing: true, logTail: "" })();
    };

    const { container } = await mountCard(false);

    expect(container.textContent).toContain("Installing…");
    expect(statusCalls).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(statusCalls).toBe(2);
  });

  it("keeps the card and shows an error when the status fetch fails", async () => {
    globalThis.fetch = () => Promise.reject(new Error("boom"));

    const { container } = await mountCard();

    expect(container.textContent).toContain("Claude Code runtime");
    expect(container.textContent).toContain("Runtime status unavailable");
  });

  it("recovers by polling after a failed status fetch", async () => {
    vi.useFakeTimers();
    fakeTimers = true;
    let fail = true;
    let statusCalls = 0;
    globalThis.fetch = () => {
      statusCalls += 1;
      if (fail) return Promise.reject(new Error("boom"));
      return statusResponse({ installed: true, sdkVersion: "0.3.337", claudePath: "/x/claude", claudeVersion: "2.1.337", installing: false, logTail: "" })();
    };

    const { container } = await mountCard(false);

    expect(container.textContent).toContain("Runtime status unavailable");
    expect(statusCalls).toBe(1);

    fail = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(statusCalls).toBe(2);
    expect(container.textContent).toContain("Installed");
    expect(container.textContent).not.toContain("Runtime status unavailable");
  });
});