import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { getModelLockUntil, isModelLockActive } from "../../open-sse/services/accountFallback.js";
import {
  createProviderConnection,
  deleteProviderConnection,
  getProviderConnectionById,
  mutateProviderConnection,
  updateProviderConnection,
} from "../../src/lib/db/repos/connectionsRepo.js";
import { clearAccountError } from "../../src/sse/services/auth.js";

const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();

async function newConnection() {
  return await createProviderConnection({
    provider: "audit-cooldown",
    authType: "apikey",
    name: `cooldown-${randomUUID()}`,
    apiKey: "test",
  });
}

describe("model cooldown expiry", () => {
  propTest(
    "expired model lock never hides a live global lock",
    property(
      gen.int({ min: 1, max: 600000 }),
      gen.int({ min: 1000, max: 600000 }),
      gen.constantFrom("model-a", "model-b", null),
      (expiredAgo, liveFor, model) => {
        const conn = {
          "modelLock_model-a": iso(-expiredAgo),
          "modelLock_model-b": iso(-expiredAgo),
          modelLock___all: iso(liveFor),
        };
        expect(isModelLockActive(conn, model)).toBe(true);
        expect(getModelLockUntil(conn, model)).toBe(conn.modelLock___all);
      },
    ),
  );

  propTest(
    "retry time uses only applicable live locks",
    property(
      gen.constantFrom(-600000, 60000, null),
      gen.constantFrom(-600000, 120000, null),
      gen.constantFrom(30000, 300000, null),
      (specificOffset, globalOffset, unrelatedOffset) => {
        const specific = specificOffset === null ? null : iso(specificOffset);
        const global = globalOffset === null ? null : iso(globalOffset);
        const unrelated = unrelatedOffset === null ? null : iso(unrelatedOffset);
        const conn = {
          "modelLock_model-a": specific,
          modelLock___all: global,
          "modelLock_model-b": unrelated,
        };
        const now = Date.now();
        const applicable = [specific, global]
          .filter((value) => value && Date.parse(value) > now)
          .map((value) => Date.parse(value));
        const until = getModelLockUntil(conn, "model-a");
        if (applicable.length === 0) expect(until).toBeNull();
        else expect(Date.parse(until)).toBe(Math.max(...applicable));
      },
    ),
  );

  it("prunes expired lock strings on write and keeps deliberate activation reset", async () => {
    const created = await newConnection();
    try {
      const key = "modelLock_model-a";
      await mutateProviderConnection(created.id, () => ({
        testStatus: "unavailable",
        lastError: "expired",
        errorCode: 429,
        [key]: iso(-1000),
      }));
      const pruned = await getProviderConnectionById(created.id);
      expect(pruned[key]).toBeUndefined();
      expect(pruned.lastError).toBe("expired");

      const future = iso(60000);
      await mutateProviderConnection(created.id, () => ({ [key]: future }));
      expect((await getProviderConnectionById(created.id))[key]).toBe(future);

      await updateProviderConnection(created.id, { testStatus: "active" });
      const activated = await getProviderConnectionById(created.id);
      expect(activated[key]).toBeUndefined();
      expect(activated.testStatus).toBe("active");
      expect(activated.lastError).toBeNull();
    } finally {
      await deleteProviderConnection(created.id);
    }
  });

  it("delayed success never clears a newer different-model lock or status", async () => {
    const created = await newConnection();
    try {
      const keyA = "modelLock_model-a";
      const keyB = "modelLock_model-b";
      const observed = iso(60000);
      const newer = iso(120000);
      await mutateProviderConnection(created.id, () => ({
        testStatus: "unavailable",
        lastError: "newer failure",
        errorCode: 429,
        [keyA]: observed,
        [keyB]: newer,
      }));
      await clearAccountError(
        created.id,
        { testStatus: "unavailable", lastError: "old failure", [keyA]: observed },
        "model-a",
      );
      const stored = await getProviderConnectionById(created.id);
      expect(stored[keyA]).toBeUndefined();
      expect(stored[keyB]).toBe(newer);
      expect(stored.testStatus).toBe("unavailable");
      expect(stored.lastError).toBe("newer failure");
      expect(stored.errorCode).toBe(429);
    } finally {
      await deleteProviderConnection(created.id);
    }
  });

  it("renewed same-model lock survives an older success snapshot", async () => {
    const created = await newConnection();
    try {
      const key = "modelLock_model-a";
      const observed = iso(60000);
      const renewed = iso(180000);
      await mutateProviderConnection(created.id, () => ({
        testStatus: "unavailable",
        lastError: "renewed failure",
        errorCode: 429,
        [key]: renewed,
      }));
      await clearAccountError(
        created.id,
        { testStatus: "unavailable", lastError: "old failure", [key]: observed },
        "model-a",
      );
      const stored = await getProviderConnectionById(created.id);
      expect(stored[key]).toBe(renewed);
      expect(stored.testStatus).toBe("unavailable");
      expect(stored.lastError).toBe("renewed failure");
    } finally {
      await deleteProviderConnection(created.id);
    }
  });

  it("clean snapshot success does not reset a lock acquired meanwhile", async () => {
    const created = await newConnection();
    try {
      const key = "modelLock_model-b";
      const future = iso(120000);
      await mutateProviderConnection(created.id, () => ({
        testStatus: "unavailable",
        lastError: "fresh failure",
        errorCode: 429,
        [key]: future,
      }));
      await clearAccountError(
        created.id,
        { testStatus: "unavailable", lastError: "old failure" },
        "model-a",
      );
      const stored = await getProviderConnectionById(created.id);
      expect(stored[key]).toBe(future);
      expect(stored.testStatus).toBe("unavailable");
      expect(stored.lastError).toBe("fresh failure");
    } finally {
      await deleteProviderConnection(created.id);
    }
  });
});
