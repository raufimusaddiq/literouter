import { describe, expect, it } from "bun:test";
import React from "react";
import { setupDom, mount } from "#test/dom";
import QuotaTable from "../../src/web/pages/dashboard/usage/components/ProviderLimits/QuotaTable.js";

setupDom("http://localhost:20128/dashboard/quota");

const row = (overrides) => ({
  name: "session (5h)",
  used: 50,
  total: 100,
  remaining: 50,
  remainingPercentage: 50,
  resetAt: null,
  ...overrides,
});

describe("QuotaTable quota source", () => {
  it("shows the live source and time for live windows", async () => {
    const { container, unmount } = await mount(
      React.createElement(QuotaTable, {
        quotas: [row({ source: "live", updatedAt: "2026-12-06T12:00:00.000Z" })],
      }),
      { settle: true },
    );
    expect(container.textContent).toContain("live");
    expect(container.textContent).toContain("12:00");
    await unmount();
  });

  it("shows no source marker for rows without one", async () => {
    const { container, unmount } = await mount(
      React.createElement(QuotaTable, { quotas: [row()] }),
      { settle: true },
    );
    expect(container.textContent).not.toContain("live");
    await unmount();
  });
});