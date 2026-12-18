import { describe, expect, it } from "bun:test";
import { createApiKey, deleteApiKey, getApiKeyByKey, getApiKeyIdentityByKey, validateApiKey } from "../../src/lib/db/repos/apiKeysRepo.js";
import { resolveKeyIdentity } from "../../src/lib/db/repos/usageRepo.js";
import { getAdapter } from "../../src/lib/db/driver.js";

describe("usage key identity cache", () => {
  it("resolves legacy usage keys from the digest cache and keeps authorization authoritative", async () => {
    const created = await createApiKey("review-keys-worker", "review-machine");
    try {
      expect(await validateApiKey(created.key)).toBe(true);
      const identity = await getApiKeyIdentityByKey(created.key);
      expect(identity).toEqual({ id: created.id });
      expect(await getApiKeyIdentityByKey(`${created.key}x`)).toBeNull();
      const cached = global.__liteRouterApiKeyCache.rows;
      expect(cached.every((row) => !Object.hasOwn(row, "key"))).toBe(true);
      expect(JSON.stringify(cached)).not.toContain(created.key);
      const prepared = {};
      await resolveKeyIdentity(prepared, created.key);
      expect(prepared.budgetKeyId).toBe(created.id);
      expect(prepared.limitKeyId).toBe(created.id);
      await expect(resolveKeyIdentity({}, `${created.key}x`)).rejects.toMatchObject({ code: "USAGE_KEY_MISSING" });
      const db = await getAdapter();
      db.run(`UPDATE apiKeys SET isActive = 0 WHERE id = ?`, [created.id]);
      const fresh = await getApiKeyByKey(created.key);
      expect(fresh?.isActive).toBe(false);
      expect(await validateApiKey(created.key)).toBe(false);
    } finally {
      await deleteApiKey(created.id);
    }
  });
});
