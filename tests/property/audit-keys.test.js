import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { digestEqual, digestSecret, safeEqual } from "../../src/shared/utils/safeEqual.js";
import { createApiKey, deleteApiKey, getApiKeyByKey, updateApiKey, validateApiKey } from "../../src/lib/db/repos/apiKeysRepo.js";

describe("key digests", () => {
  propTest(
    "timing-safe comparison matches string equality",
    property(gen.string({ minLength: 0, maxLength: 80 }), gen.string({ minLength: 0, maxLength: 80 }), (a, b) => {
      expect(safeEqual(a, b)).toBe(a === b);
    }),
  );

  it("returns fixed-length digests and rejects malformed comparisons", () => {
    expect(digestSecret("secret").length).toBe(32);
    expect(digestSecret(undefined).length).toBe(32);
    expect(digestEqual(digestSecret("a"), digestSecret("a"))).toBe(true);
    expect(digestEqual(digestSecret("a"), digestSecret("b"))).toBe(false);
    expect(digestEqual(digestSecret("a").subarray(0, 31), digestSecret("a"))).toBe(false);
    expect(digestEqual(null, digestSecret("a"))).toBe(false);
  });
});

describe("api key lookup cache", () => {
  it("keeps precomputed keyed digests only and invalidates on update", async () => {
    const created = await createApiKey("audit-keys-worker", "audit-machine");
    try {
      expect(await validateApiKey(created.key)).toBe(true);
      const cached = global.__liteRouterApiKeyCache.rows;
      expect(cached.every((row) => !Object.hasOwn(row, "key"))).toBe(true);
      expect(JSON.stringify(cached)).not.toContain(created.key);
      expect(cached.every((row) => Buffer.isBuffer(row.keyDigest) && row.keyDigest.length === 32)).toBe(true);
      const digestRef = cached.find((row) => row.id === created.id).keyDigest;
      expect(await validateApiKey(created.key)).toBe(true);
      expect(global.__liteRouterApiKeyCache.rows.find((row) => row.id === created.id).keyDigest).toBe(digestRef);
      expect(await validateApiKey(`${created.key}x`)).toBe(false);
      const record = await getApiKeyByKey(created.key);
      expect(record?.id).toBe(created.id);
      expect(record?.key).toBe(created.key);
      expect(await getApiKeyByKey(`${created.key}x`)).toBeNull();
      await updateApiKey(created.id, { isActive: false });
      expect(global.__liteRouterApiKeyCache.rows).toBeNull();
      expect(await validateApiKey(created.key)).toBe(false);
    } finally {
      await deleteApiKey(created.id);
    }
  });
});
