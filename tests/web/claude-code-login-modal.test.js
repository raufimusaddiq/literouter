import { describe, it, expect, afterEach } from "bun:test";
import { act } from "react";
import React from "react";
import { vi } from "#test/vi";
import { setupDom, mount, click, flush } from "#test/dom";

setupDom("http://localhost:20128/dashboard/providers/claude");

const originalFetch = globalThis.fetch;
let unmountModal = null;
let fakeTimers = false;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (fakeTimers) await act(async () => { vi.runOnlyPendingTimers(); });
  if (unmountModal) {
    const unmount = unmountModal;
    unmountModal = null;
    await unmount();
  }
  if (fakeTimers) {
    vi.useRealTimers();
    fakeTimers = false;
  }
});

const jsonResponse = (payload, status = 200) => () =>
  Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(payload) });

const runningView = (extra = {}) => ({
  connectionId: "c-1",
  mode: "claude-login",
  running: true,
  url: "https://claude.ai/oauth/code?x=1",
  output: "",
  exitCode: null,
  signedIn: false,
  stopped: false,
  timedOut: false,
  error: null,
  ...extra,
});

const loadModal = () => import("../../src/web/pages/dashboard/providers/[id]/ClaudeCodeLoginModal.js");

const mountModal = async (props = {}, settle = true) => {
  const { default: ClaudeCodeLoginModal } = await loadModal();
  const mounted = await mount(
    React.createElement(ClaudeCodeLoginModal, {
      isOpen: true,
      connection: null,
      onClose: () => {},
      onDone: () => {},
      ...props,
    }),
    { settle },
  );
  unmountModal = mounted.unmount;
  await act(async () => {});
  return mounted;
};

const buttonWith = (container, text) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent.includes(text));

const reactPropsOf = (node) => {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps"));
  return key ? node[key] : null;
};

const installedRuntime = () => jsonResponse({ installed: true, installing: false, logTail: "" });

describe("ClaudeCodeLoginModal", () => {
  it("offers both modes, starts the job and shows the URL as a link with a code field", async () => {
    const posts = [];
    globalThis.fetch = (url, init) => {
      if (String(url) === "/api/claude-agent/status") return installedRuntime()();
      if (String(url) === "/api/claude-agent/login") {
        posts.push(JSON.parse(init.body));
        return jsonResponse(runningView())();
      }
      return jsonResponse({ found: false })();
    };

    const { container } = await mountModal();
    expect(container.textContent).toContain("Sign in with Claude Code");
    expect(buttonWith(container, "Claude login")).toBeDefined();
    expect(buttonWith(container, "Setup token")).toBeDefined();

    await click(buttonWith(container, "Setup token"));
    await click(buttonWith(container, "Start sign-in"));
    await flush();

    expect(posts).toEqual([{ connectionId: null, mode: "setup-token" }]);
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://claude.ai/oauth/code?x=1");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(container.textContent).toContain("Open the sign-in page");
    expect(container.querySelector("input")).not.toBeNull();
    expect(buttonWith(container, "Cancel sign-in")).toBeDefined();
  });

  it("submits the pasted code to the login job", async () => {
    const posts = [];
    globalThis.fetch = (url, init) => {
      if (String(url) === "/api/claude-agent/status") return installedRuntime()();
      if (String(url) === "/api/claude-agent/login") return jsonResponse(runningView())();
      if (String(url) === "/api/claude-agent/login/code") {
        posts.push(JSON.parse(init.body));
        return jsonResponse(runningView())();
      }
      return jsonResponse({ found: false })();
    };

    const { container } = await mountModal();
    await click(buttonWith(container, "Start sign-in"));
    await flush();

    const input = container.querySelector("input");
    input.value = "abc123";
    await act(async () => { reactPropsOf(input).onChange({ target: { value: "abc123" } }); });
    expect(input.value).toBe("abc123");
    expect(buttonWith(container, "Send code").disabled).toBe(false);
    const form = container.querySelector("form");
    await act(async () => {
      if (typeof form.requestSubmit === "function") form.requestSubmit();
      else form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(posts).toEqual([{ connectionId: "c-1", code: "abc123" }]);
  });

  it("cancels the sign-in", async () => {
    const posts = [];
    globalThis.fetch = (url, init) => {
      if (String(url) === "/api/claude-agent/status") return installedRuntime()();
      if (String(url) === "/api/claude-agent/login") return jsonResponse(runningView())();
      if (String(url) === "/api/claude-agent/login/cancel") {
        posts.push(JSON.parse(init.body));
        return jsonResponse(runningView({ running: false, stopped: true, url: null }))();
      }
      return jsonResponse({ found: false })();
    };

    const { container } = await mountModal();
    await click(buttonWith(container, "Start sign-in"));
    await flush();
    await click(buttonWith(container, "Cancel sign-in"));
    await flush();

    expect(posts).toEqual([{ connectionId: "c-1" }]);
    expect(container.textContent).toContain("Cancelled");
    expect(buttonWith(container, "Start over")).toBeDefined();
  });

  it("triggers the runtime install and shows its state when nothing is installed", async () => {
    const installs = [];
    globalThis.fetch = (url, init) => {
      if (String(url) === "/api/claude-agent/status") return jsonResponse({ installed: false, installing: false, logTail: "" })();
      if (String(url) === "/api/claude-agent/install") {
        installs.push(JSON.parse(init.body || "{}"));
        return jsonResponse({ installed: false, installing: false })();
      }
      return jsonResponse({ found: false })();
    };

    const { container } = await mountModal();

    expect(installs).toEqual([{}]);
    expect(container.textContent).toContain("Claude Code runtime is not installed — install it to sign in.");
    expect(buttonWith(container, "Start sign-in")).toBeUndefined();
  });

  it("shows the installing state and polls while the runtime installs", async () => {
    vi.useFakeTimers();
    fakeTimers = true;
    let statusCalls = 0;
    globalThis.fetch = (url) => {
      if (String(url) === "/api/claude-agent/status") {
        statusCalls += 1;
        return jsonResponse({ installed: false, installing: true, logTail: "" })();
      }
      if (String(url) === "/api/claude-agent/install") return jsonResponse({ installed: false, installing: true })();
      return jsonResponse({ found: false })();
    };

    const { container } = await mountModal({}, false);
    expect(container.textContent).toContain("Installing the Claude Code runtime…");
    expect(statusCalls).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(statusCalls).toBe(2);
  });

  it("reports done and closes when the sign-in succeeds", async () => {
    vi.useFakeTimers();
    fakeTimers = true;
    let doneCalls = 0;
    let closeCalls = 0;
    globalThis.fetch = (url) => {
      if (String(url) === "/api/claude-agent/status") return installedRuntime()();
      if (String(url) === "/api/claude-agent/login") return jsonResponse(runningView())();
      if (String(url).startsWith("/api/claude-agent/login/status")) {
        return jsonResponse(runningView({ running: false, signedIn: true, url: null }))();
      }
      return jsonResponse({ found: false })();
    };

    const { container } = await mountModal({ onDone: () => { doneCalls += 1; }, onClose: () => { closeCalls += 1; } }, false);
    await click(buttonWith(container, "Start sign-in"));
    await act(async () => {});

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(doneCalls).toBe(1);
    expect(closeCalls).toBe(1);
  });
});