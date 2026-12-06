import { describe, it, expect, afterEach } from "bun:test";
import React from "react";
import { setupDom, mount, click, flush } from "#test/dom";

setupDom("http://localhost:20128/dashboard/providers/claude");

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const stubFetch = (status, posts) => {
  globalThis.fetch = (url, init) => {
    if (String(url) === "/api/claude-agent/install") {
      posts.push(JSON.parse(init.body));
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(status) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(status) });
  };
};

describe("ClaudeAgentCard", () => {
  it("shows the installed runtime, versions and the install.log tail, and Reinstall posts force", async () => {
    const posts = [];
    stubFetch({
      installed: true,
      sdkVersion: "0.3.337",
      claudePath: "/x/claude",
      claudeVersion: "2.1.337",
      installing: false,
      logTail: "line one\nline two",
    }, posts);

    const { default: ClaudeAgentCard } = await import("../../src/web/pages/dashboard/providers/[id]/ClaudeAgentCard.js");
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
    stubFetch({ installed: false, sdkVersion: null, claudePath: null, claudeVersion: null, installing: false, logTail: "" }, posts);

    const { default: ClaudeAgentCard } = await import("../../src/web/pages/dashboard/providers/[id]/ClaudeAgentCard.js");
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
});