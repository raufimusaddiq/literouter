import { describe, expect, it } from "bun:test";
import React from "react";
import { setupDom, mount } from "#test/dom";
import QuotaTable from "../../src/web/pages/dashboard/usage/components/ProviderLimits/QuotaTable.js";
import { parseQuotaData } from "../../src/web/pages/dashboard/usage/components/ProviderLimits/utils.js";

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

  it("parses merged live quotas when the poll result also carries a message", () => {
    const parsed = parseQuotaData("claude", {
      message: "Claude connected. Usage details require admin access.",
      quotas: {
        "session (5h)": { used: 30, total: 100, remaining: 70, remainingPercentage: 70, resetAt: null, source: "live", updatedAt: "2026-12-06T12:00:00.000Z", status: "allowed" },
      },
    });
    expect(parsed.map((quota) => quota.name)).toEqual(["session (5h)"]);
    expect(parsed[0]).toMatchObject({ used: 30, source: "live", updatedAt: "2026-12-06T12:00:00.000Z", status: "allowed" });
  });

  it("keeps the error row when a message-only result has no quotas", () => {
    const parsed = parseQuotaData("claude", { message: "Claude connected. Usage API requires admin permissions." });
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe("error");
    expect(parsed[0].message).toBeTruthy();
  });
});