import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  withCredentialRefreshLock,
  markRefreshPersisted,
  isRefreshPersisted,
  mergeRefreshedCredentials,
} from "../../open-sse/services/oauthCredentialManager.js";
import { refreshAndUpdateCredentials } from "../../src/app/api/usage/[connectionId]/route.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

describe("shared credential refresh lifecycle", () => {
  it("coalesces concurrent refreshes by connection identity", async () => {
    const gate = deferred();
    const creds = { connectionId: randomUUID(), refreshToken: "old", accessToken: "a0" };
    let calls = 0;
    const refresh = async () => {
      calls += 1;
      await gate.promise;
      return { accessToken: "new", refreshToken: "rotated" };
    };
    const first = withCredentialRefreshLock("claude", creds, refresh);
    const second = withCredentialRefreshLock("claude", { ...creds }, refresh);
    gate.resolve();
    const [r1, r2] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(r2).toBe(r1);
    expect(r2.accessToken).toBe("new");
  });

  it("is reentrant for executors that share the manager lock", async () => {
    const creds = { connectionId: randomUUID(), refreshToken: "old" };
    const result = await withCredentialRefreshLock("chatgpt", creds, () =>
      withCredentialRefreshLock("chatgpt", creds, async () => ({ accessToken: "nested", refreshToken: "rotated" }))
    );
    expect(result.accessToken).toBe("nested");
  });

  it("keeps the shared refresh alive when one waiter aborts", async () => {
    const gate = deferred();
    const creds = { connectionId: randomUUID(), refreshToken: "old" };
    const controller = new AbortController();
    let calls = 0;
    const refresh = async () => {
      calls += 1;
      await gate.promise;
      return { accessToken: "new", refreshToken: "rotated" };
    };
    const owner = withCredentialRefreshLock("claude", creds, refresh);
    const waiter = withCredentialRefreshLock("claude", { ...creds }, refresh, { signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    await expect(waiter).rejects.toMatchObject({ name: "AbortError" });
    gate.resolve();
    await expect(owner).resolves.toMatchObject({ accessToken: "new" });
    expect(calls).toBe(1);
  });

  it("reuses a completed refresh for late callers holding the same stale tokens", async () => {
    const creds = { connectionId: randomUUID(), refreshToken: "old" };
    let calls = 0;
    const refresh = async () => {
      calls += 1;
      return { accessToken: "new", refreshToken: "rotated" };
    };
    const first = await withCredentialRefreshLock("claude", creds, refresh);
    const second = await withCredentialRefreshLock("claude", { ...creds }, refresh);
    expect(calls).toBe(1);
    expect(second).toEqual(first);
  });

  it("carries the persisted marker through shared refresh results", async () => {
    const creds = { connectionId: randomUUID(), refreshToken: "old" };
    const result = await withCredentialRefreshLock("claude", creds, async () =>
      markRefreshPersisted({ accessToken: "new", refreshToken: "rotated" })
    );
    expect(isRefreshPersisted(result)).toBe(true);
  });

  it("does not reuse a newer-generation result for a waiter holding newer credentials", async () => {
    const gate = deferred();
    const id = randomUUID();
    const stale = { connectionId: id, accessToken: "a0", refreshToken: "r0" };
    const newer = { connectionId: id, accessToken: "a1", refreshToken: "r1" };
    let calls = 0;
    const staleRefresh = async () => {
      calls += 1;
      await gate.promise;
      return { accessToken: "a2", refreshToken: "r2" };
    };
    const newerRefresh = async () => {
      calls += 1;
      return { accessToken: "a3", refreshToken: "r3" };
    };
    const owner = withCredentialRefreshLock("claude", stale, staleRefresh);
    const waiter = withCredentialRefreshLock("claude", newer, newerRefresh);
    gate.resolve();
    const [ownerResult, waiterResult] = await Promise.all([owner, waiter]);
    expect(calls).toBe(2);
    expect(ownerResult.accessToken).toBe("a2");
    expect(waiterResult.accessToken).toBe("a3");
  });

  it("reruns a waiter refresh when the shared result did not rotate credentials", async () => {
    const gate = deferred();
    const creds = { connectionId: randomUUID(), accessToken: "a0", refreshToken: "r0" };
    let calls = 0;
    const refresh = async () => {
      calls += 1;
      if (calls === 1) await gate.promise;
      return calls === 1 ? { accessToken: "a0", refreshToken: "r0" } : { accessToken: "a1", refreshToken: "r1" };
    };
    const owner = withCredentialRefreshLock("claude", creds, refresh);
    const waiter = withCredentialRefreshLock("claude", { ...creds }, refresh);
    gate.resolve();
    const [ownerResult, waiterResult] = await Promise.all([owner, waiter]);
    expect(calls).toBe(2);
    expect(ownerResult.accessToken).toBe("a0");
    expect(waiterResult.accessToken).toBe("a1");
  });

  it("stops an aborted usage refresh before provider work", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      refreshAndUpdateCredentials({ id: "none", provider: "claude", authType: "oauth" }, false, null, controller.signal)
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("refreshed credential merge", () => {
  propTest(
    "preserves unrotated refresh tokens and provider-specific data",
    property(
      gen.string({ minLength: 1, maxLength: 32 }),
      gen.string({ minLength: 1, maxLength: 32 }),
      (accessToken, refreshToken) => {
        const merged = mergeRefreshedCredentials(
          "claude",
          { refreshToken, providerSpecificData: { keep: true } },
          { accessToken, providerSpecificData: { next: true } },
          1_800_000_000_000
        );
        expect(merged.accessToken).toBe(accessToken);
        expect(merged.refreshToken).toBe(refreshToken);
        expect(merged.providerSpecificData).toEqual({ keep: true, next: true });
        expect(merged.lastRefreshAt).toBe(new Date(1_800_000_000_000).toISOString());
      }
    ),
  );
});
