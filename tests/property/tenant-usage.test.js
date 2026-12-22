import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { getAdapter } from "../../src/lib/db/driver.js";
import { createApiKey, deleteApiKey, flushUsageQueue } from "../../src/lib/db/index.js";
import { __usageBuffer__, _resetLiveStatsCache, _resetUsageDailyCache, recoverUsageRetries } from "../../src/lib/db/repos/usageRepo.js";
import { getLocalDateKey } from "../../src/lib/db/repos/usageHelpers.js";
import { createAccountingAttempt } from "../../src/sse/services/chatAdmission.js";
import { saveUsageStats } from "../../open-sse/handlers/chatCore/requestDetail.js";
import { fingerprintKey } from "../../open-sse/utils/keyFingerprint.js";
import { parseTenantLabel } from "../../src/shared/utils/tenant.js";
import { GET } from "../../src/app/api/v1/usage/route.js";
import { POST } from "../../src/app/api/v1/chat/completions/route.js";
import { createProviderConnection, deleteProviderConnection } from "../../src/lib/db/repos/connectionsRepo.js";
import { createProviderNode, deleteProviderNode } from "../../src/lib/db/repos/nodesRepo.js";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789_-";
const TAIL = gen.array(gen.constantFrom(...ALPHABET.split("")), { minLength: 0, maxLength: 63 });
const LEAD = gen.constantFrom("a", "z", "0", "9");

function requestUsage(key, { since, tenant, dayBoundary } = {}) {
  const url = new URL("http://localhost/v1/usage");
  if (since !== undefined) url.searchParams.set("since", since);
  if (tenant !== undefined) url.searchParams.set("tenant", tenant);
  if (dayBoundary !== undefined) url.searchParams.set("dayBoundary", dayBoundary);
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  return new Request(url, { headers });
}

function insertRow(adapter, row) {
  adapter.run(
    `INSERT INTO usageHistory(timestamp, provider, model, apiKey, tenant, endpoint, promptTokens, completionTokens, cost, status, tokens, meta)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.timestamp,
      row.provider || "test-provider",
      row.model,
      row.apiKey,
      row.tenant ?? null,
      row.endpoint || "/v1/chat/completions",
      row.prompt ?? 0,
      row.completion ?? 0,
      row.cost ?? 0,
      row.status || "ok",
      JSON.stringify({
        prompt_tokens: row.prompt ?? 0,
        completion_tokens: row.completion ?? 0,
        cached_tokens: row.cached ?? 0,
      }),
      "{}",
    ],
  );
}

function cleanupModels(adapter, models, keys = []) {
  for (const model of models) {
    const rk = adapter.get(`SELECT id FROM usageRollupKey WHERE model = ?`, [model]);
    if (rk) {
      adapter.run(`DELETE FROM usageRollup WHERE keyId = ?`, [rk.id]);
      adapter.run(`DELETE FROM usageRollupKey WHERE id = ?`, [rk.id]);
    }
    adapter.run(`DELETE FROM usageHistory WHERE model = ?`, [model]);
  }
  for (const key of keys) adapter.run(`DELETE FROM usageHistory WHERE apiKey = ?`, [fingerprintKey(key)]);
}

async function waitForBuffered(initialSize, expected) {
  for (let i = 0; i < 400; i++) {
    if (__usageBuffer__.size() >= initialSize + expected) return;
    await Bun.sleep(5);
  }
  throw new Error(`usage buffer did not reach ${initialSize + expected}`);
}

describe("tenant labels", () => {
  propTest(
    "valid labels round trip and malformed labels are dropped",
    property(LEAD, TAIL, (lead, tail) => {
      const label = lead + tail.join("");
      expect(parseTenantLabel(label)).toBe(label);
      expect(parseTenantLabel(`A${label}`)).toBeNull();
      expect(parseTenantLabel(`-${label}`)).toBeNull();
      expect(parseTenantLabel(`_${label}`)).toBeNull();
      expect(parseTenantLabel(`${label}!`)).toBeNull();
      expect(parseTenantLabel(`${label}x`)).toBe(label.length < 64 ? `${label}x` : null);
    }),
  );

  it("accepts 64 characters and rejects longer, uppercase, empty and non-string values", () => {
    expect(parseTenantLabel("a")).toBe("a");
    expect(parseTenantLabel("0_rest-1")).toBe("0_rest-1");
    expect(parseTenantLabel("a".repeat(64))).toBe("a".repeat(64));
    expect(parseTenantLabel("a".repeat(65))).toBeNull();
    expect(parseTenantLabel("Acme")).toBeNull();
    expect(parseTenantLabel("-acme")).toBeNull();
    expect(parseTenantLabel("acme.co")).toBeNull();
    expect(parseTenantLabel("")).toBeNull();
    expect(parseTenantLabel(null)).toBeNull();
    expect(parseTenantLabel(undefined)).toBeNull();
    expect(parseTenantLabel(7)).toBeNull();
  });
});

describe("GET /v1/usage", () => {
  it("returns only the calling key's rows and keeps tenants isolated between keys", async () => {
    const adapter = await getAdapter();
    const model = `tenant-isolation-${crypto.randomUUID()}`;
    const keyA = await createApiKey(`tenant-a-${crypto.randomUUID()}`, "tenant-test");
    const keyB = await createApiKey(`tenant-b-${crypto.randomUUID()}`, "tenant-test");
    const ts = "2099-04-05T06:07:08.000Z";
    const since = new Date(Date.now() - 86400000).toISOString();
    try {
      insertRow(adapter, {
        timestamp: ts, provider: "p1", model, apiKey: fingerprintKey(keyA.key),
        tenant: "shared", prompt: 10, completion: 5, cached: 3, cost: 0.25,
      });
      insertRow(adapter, {
        timestamp: ts, provider: "p1", model, apiKey: fingerprintKey(keyB.key),
        tenant: "shared", prompt: 900, completion: 90, cached: 40, cost: 9.5,
      });

      const resA = await GET(requestUsage(keyA.key, { since }));
      expect(resA.status).toBe(200);
      expect(resA.headers.get("cache-control")).toBe("no-store");
      const bodyA = await resA.json();
      expect(bodyA.currency).toBe("USD");
      expect(bodyA.since).toBe(since);
      expect(bodyA.rows).toEqual([{
        day: getLocalDateKey(ts), tenant: "shared", model, provider: "p1",
        calls: 1, inputTokens: 10, outputTokens: 5, cachedTokens: 3, costUsd: 0.25, unpricedCalls: 0,
      }]);

      const resB = await GET(requestUsage(keyB.key, { since }));
      const bodyB = await resB.json();
      expect(bodyB.rows).toEqual([{
        day: getLocalDateKey(ts), tenant: "shared", model, provider: "p1",
        calls: 1, inputTokens: 900, outputTokens: 90, cachedTokens: 40, costUsd: 9.5, unpricedCalls: 0,
      }]);
    } finally {
      cleanupModels(adapter, [model], [keyA.key, keyB.key]);
      await deleteApiKey(keyA.id);
      await deleteApiKey(keyB.id);
    }
  });

  it("per-tenant sums equal the key total and tenant filters narrow rows and labelledSince", async () => {
    const adapter = await getAdapter();
    const modelPaid = `tenant-paid-${crypto.randomUUID()}`;
    const modelFree = `tenant-free-${crypto.randomUUID()}:free`;
    const key = await createApiKey(`tenant-sum-${crypto.randomUUID()}`, "tenant-test");
    const tsOld = "2099-03-01T10:00:00.000Z";
    const tsNew = "2099-03-02T10:00:00.000Z";
    const since = new Date(Date.now() - 86400000).toISOString();
    try {
      insertRow(adapter, {
        timestamp: tsOld, provider: "p1", model: modelPaid, apiKey: fingerprintKey(key.key),
        tenant: "alpha", prompt: 10, completion: 4, cached: 2, cost: 0.1,
      });
      insertRow(adapter, {
        timestamp: tsNew, provider: "p1", model: modelPaid, apiKey: fingerprintKey(key.key),
        tenant: "alpha", prompt: 20, completion: 6, cached: 0, cost: 0.2,
      });
      insertRow(adapter, {
        timestamp: tsNew, provider: "p2", model: modelFree, apiKey: fingerprintKey(key.key),
        tenant: "beta", prompt: 5, completion: 0, cost: 0,
      });
      insertRow(adapter, {
        timestamp: tsNew, provider: "p1", model: modelPaid, apiKey: fingerprintKey(key.key),
        tenant: null, prompt: 7, completion: 3, cost: 0.05,
      });
      insertRow(adapter, {
        timestamp: tsNew, provider: "p1", model: modelPaid, apiKey: fingerprintKey(key.key),
        tenant: "alpha", prompt: 100, completion: 100, cost: 0, status: "error",
      });

      const all = await (await GET(requestUsage(key.key, { since }))).json();
      expect(all.rows.reduce((n, r) => n + r.calls, 0)).toBe(4);
      expect(all.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(42);
      expect(all.rows.reduce((n, r) => n + r.outputTokens, 0)).toBe(13);
      expect(all.rows.reduce((n, r) => n + r.cachedTokens, 0)).toBe(2);
      expect(all.rows.reduce((n, r) => n + r.costUsd, 0)).toBeCloseTo(0.35);
      expect(all.labelledSince).toBe(tsOld);
      expect(all.rows.find((r) => r.tenant === null)?.calls).toBe(1);
      expect(all.rows.find((r) => r.model === modelFree)?.unpricedCalls).toBe(0);

      const alpha = await (await GET(requestUsage(key.key, { since, tenant: "alpha" }))).json();
      expect(alpha.rows.every((r) => r.tenant === "alpha")).toBe(true);
      expect(alpha.rows.reduce((n, r) => n + r.calls, 0)).toBe(2);
      expect(alpha.rows.reduce((n, r) => n + r.inputTokens, 0)).toBe(30);
      expect(alpha.rows.reduce((n, r) => n + r.outputTokens, 0)).toBe(10);
      expect(alpha.rows.reduce((n, r) => n + r.costUsd, 0)).toBeCloseTo(0.3);
      expect(alpha.labelledSince).toBe(tsOld);

      const beta = await (await GET(requestUsage(key.key, { since, tenant: "beta" }))).json();
      expect(beta.rows).toHaveLength(1);
      expect(beta.rows[0]).toMatchObject({
        tenant: "beta", model: modelFree, calls: 1, inputTokens: 5,
        outputTokens: 0, costUsd: 0, unpricedCalls: 0,
      });
      expect(beta.labelledSince).toBe(tsNew);

      const alphaBetaCalls = alpha.rows.reduce((n, r) => n + r.calls, 0) + beta.rows.reduce((n, r) => n + r.calls, 0);
      const unlabelled = all.rows.filter((r) => r.tenant === null).reduce((n, r) => n + r.calls, 0);
      expect(alphaBetaCalls + unlabelled).toBe(all.rows.reduce((n, r) => n + r.calls, 0));
    } finally {
      cleanupModels(adapter, [modelPaid, modelFree], [key.key]);
      await deleteApiKey(key.id);
    }
  });

  it("includes buffered usage writes and records the accounting attempt's tenant", async () => {
    const adapter = await getAdapter();
    const model = `tenant-buffer-${crypto.randomUUID()}`;
    const key = await createApiKey(`tenant-buffer-${crypto.randomUUID()}`, "tenant-test");
    const ts = new Date().toISOString();
    const dateKey = getLocalDateKey(ts);
    const priorDay = adapter.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
    const since = new Date(Date.now() - 86400000).toISOString();
    try {
      const attempt = createAccountingAttempt(key.id);
      attempt.tenant = "acme";
      const initialSize = __usageBuffer__.size();
      const pending = saveUsageStats({
        provider: "test-provider",
        model,
        tokens: { prompt_tokens: 11, completion_tokens: 7 },
        apiKey: key.key,
        accountingAttempt: attempt,
        silent: true,
      });
      await waitForBuffered(initialSize, 1);
      const res = await GET(requestUsage(key.key, { since, tenant: "acme" }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect([dateKey, getLocalDateKey()]).toContain(body.rows[0]?.day);
      expect(body.rows).toEqual([{
        day: body.rows[0]?.day, tenant: "acme", model, provider: "test-provider",
        calls: 1, inputTokens: 11, outputTokens: 7, cachedTokens: 0, costUsd: 0, unpricedCalls: 1,
      }]);
      await pending;
    } finally {
      await flushUsageQueue({ drainAll: true, force: true });
      cleanupModels(adapter, [model], [key.key]);
      if (priorDay) {
        adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, priorDay.data]);
      } else {
        adapter.run(`DELETE FROM usageDaily WHERE dateKey = ?`, [dateKey]);
      }
      await deleteApiKey(key.id);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });

  it("keeps the tenant label through the usageRetry journal and recovery", async () => {
    const adapter = await getAdapter();
    const model = `tenant-retry-${crypto.randomUUID()}`;
    const trigger = `tenant_fail_${crypto.randomUUID().replaceAll("-", "_")}`;
    const key = await createApiKey(model, "tenant-test");
    const ts = new Date().toISOString();
    const dateKey = getLocalDateKey(ts);
    const priorDay = adapter.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
    const attempt = createAccountingAttempt(key.id);
    const eventId = attempt.eventId;
    attempt.tenant = "acme-retry";
    let pending;
    try {
      adapter.run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON usageHistory WHEN NEW.model = '${model}' BEGIN SELECT RAISE(ABORT, 'transient'); END`);
      const initialSize = __usageBuffer__.size();
      pending = saveUsageStats({
        provider: "test-provider",
        model,
        tokens: { prompt_tokens: 2, completion_tokens: 3 },
        apiKey: key.key,
        accountingAttempt: attempt,
        silent: true,
      });
      await waitForBuffered(initialSize, 1);
      await expect(flushUsageQueue({ drainAll: false, force: true })).rejects.toThrow();
      const journal = adapter.get(`SELECT data FROM usageRetry WHERE eventId = ?`, [eventId]);
      expect(JSON.parse(journal.data).tenant).toBe("acme-retry");
      adapter.run(`DROP TRIGGER ${trigger}`);
      await expect(flushUsageQueue({ drainAll: true, force: true })).resolves.toBe(true);
      await expect(pending).resolves.toBe(true);
      expect(adapter.get(`SELECT tenant FROM usageHistory WHERE eventId = ?`, [eventId])).toEqual({ tenant: "acme-retry" });

      adapter.run(`DELETE FROM usageHistory WHERE eventId = ?`, [eventId]);
      adapter.run(`INSERT INTO usageRetry(eventId, data) VALUES(?, ?)`, [eventId, journal.data]);
      await recoverUsageRetries();
      expect(adapter.get(`SELECT tenant FROM usageHistory WHERE eventId = ?`, [eventId])).toEqual({ tenant: "acme-retry" });
    } finally {
      adapter.run(`DROP TRIGGER IF EXISTS ${trigger}`);
      cleanupModels(adapter, [model], [key.key]);
      adapter.run(`DELETE FROM usageRetry WHERE eventId = ?`, [eventId]);
      if (priorDay) {
        adapter.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, priorDay.data]);
      } else {
        adapter.run(`DELETE FROM usageDaily WHERE dateKey = ?`, [dateKey]);
      }
      await deleteApiKey(key.id);
      _resetUsageDailyCache();
      _resetLiveStatsCache();
    }
  });

  it("returns 401 without a valid active key and 400 for invalid query parameters", async () => {
    const adapter = await getAdapter();
    const key = await createApiKey(`tenant-validation-${crypto.randomUUID()}`, "tenant-test");
    const since = new Date(Date.now() - 86400000).toISOString();
    try {
      expect((await GET(requestUsage(null, { since }))).status).toBe(401);
      expect((await GET(requestUsage("missing-key", { since }))).status).toBe(401);
      expect((await GET(requestUsage(key.key, { since }))).status).toBe(200);
      adapter.run(`UPDATE apiKeys SET isActive = 0 WHERE id = ?`, [key.id]);
      expect((await GET(requestUsage(key.key, { since }))).status).toBe(401);
      adapter.run(`UPDATE apiKeys SET isActive = 1 WHERE id = ?`, [key.id]);
      expect((await GET(requestUsage(key.key))).status).toBe(400);
      expect((await GET(requestUsage(key.key, { since: "not-a-date" }))).status).toBe(400);
      expect((await GET(requestUsage(key.key, { since: new Date(Date.now() - 101 * 86400000).toISOString() }))).status).toBe(400);
      expect((await GET(requestUsage(key.key, { since, tenant: "Acme" }))).status).toBe(400);
      expect((await GET(requestUsage(key.key, { since, tenant: "-acme" }))).status).toBe(400);
      expect((await GET(requestUsage(key.key, { since, tenant: "a".repeat(65) }))).status).toBe(400);
      expect((await GET(requestUsage(key.key, { since, tenant: "" }))).status).toBe(400);
    } finally {
      await deleteApiKey(key.id);
    }
  });
});

describe("GET /v1/usage day boundary", () => {
  it("uses the app's local day by default and the UTC day on request", async () => {
    const adapter = await getAdapter();
    const model = `tenant-day-${crypto.randomUUID()}`;
    const key = await createApiKey(`tenant-day-${crypto.randomUUID()}`, "tenant-test");
    const previousTz = process.env.TZ;
    const utcDay = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const nextDay = new Date(Date.parse(`${utcDay}T00:00:00.000Z`) + 86400000).toISOString().slice(0, 10);
    const since = `${utcDay}T00:00:00.000Z`;
    process.env.TZ = "Asia/Jakarta";
    try {
      for (const time of ["16:59:59.999", "17:00:00.000", "17:30:00.000"]) {
        insertRow(adapter, {
          timestamp: `${utcDay}T${time}Z`, provider: "p1", model, apiKey: fingerprintKey(key.key),
          tenant: "acme", prompt: 10, completion: 1, cost: 0.5,
        });
      }
      const local = await (await GET(requestUsage(key.key, { since }))).json();
      expect(local.dayBoundary).toBe("local");
      expect(local.rows.map((r) => [r.day, r.calls])).toEqual([[utcDay, 1], [nextDay, 2]]);
      expect(local.rows[1].day).toBe(getLocalDateKey(`${utcDay}T17:30:00.000Z`));

      const utc = await (await GET(requestUsage(key.key, { since, dayBoundary: "utc" }))).json();
      expect(utc.dayBoundary).toBe("utc");
      expect(utc.rows.map((r) => [r.day, r.calls, r.costUsd])).toEqual([[utcDay, 3, 1.5]]);

      expect((await GET(requestUsage(key.key, { since, dayBoundary: "moon" }))).status).toBe(400);
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
      cleanupModels(adapter, [model], [key.key]);
      await deleteApiKey(key.id);
    }
  });
});

describe("x-tenant through a chat request", () => {
  it("records a valid label, never forwards it, and serves unlabelled and malformed requests as before", async () => {
    const adapter = await getAdapter();
    const id = crypto.randomUUID();
    const model = `tenant-chat-${id}`;
    const prefix = `tenant${id.slice(0, 8)}`;
    const seen = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        seen.push({ headers: Object.fromEntries(request.headers.entries()), body: await request.text() });
        return Response.json({
          id: "chatcmpl-tenant", object: "chat.completion", created: 1, model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
        });
      },
    });
    const baseUrl = `http://127.0.0.1:${upstream.port}/v1`;
    const node = await createProviderNode({ id: `openai-compatible-chat-${id}`, type: "openai-compatible", name: prefix, prefix, apiType: "chat", baseUrl });
    const connection = await createProviderConnection({
      provider: node.id, authType: "apikey", name: prefix, apiKey: "upstream-key",
      providerSpecificData: { prefix, apiType: "chat", baseUrl, nodeName: prefix },
    });
    const key = await createApiKey(`tenant-chat-${id}`, "tenant-test");
    const since = new Date(Date.now() - 86400000).toISOString();
    try {
      for (const label of ["acme", null, "Not Valid!"]) {
        const headers = { "Content-Type": "application/json", Authorization: `Bearer ${key.key}` };
        if (label) headers["X-Tenant"] = label;
        const res = await POST(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers,
          body: JSON.stringify({ model: `${prefix}/${model}`, stream: false, messages: [{ role: "user", content: "hi" }] }),
        }));
        expect(res.status).toBe(200);
        expect((await res.json()).choices[0].message.content).toBe("ok");
      }
      expect(seen).toHaveLength(3);
      expect(seen.every((r) => !("x-tenant" in r.headers))).toBe(true);
      expect(seen[1].body).toBe(seen[0].body);
      expect(seen[2].body).toBe(seen[0].body);

      let rows = [];
      for (let i = 0; i < 100; i++) {
        rows = (await (await GET(requestUsage(key.key, { since, dayBoundary: "utc" }))).json()).rows;
        if (rows.reduce((n, r) => n + r.calls, 0) === 3) break;
        await Bun.sleep(10);
      }
      const calls = (tenant) => rows.filter((r) => r.tenant === tenant).reduce((n, r) => n + r.calls, 0);
      expect(calls("acme")).toBe(1);
      expect(calls(null)).toBe(2);
    } finally {
      upstream.stop(true);
      cleanupModels(adapter, [model], [key.key]);
      await deleteProviderConnection(connection.id);
      await deleteProviderNode(node.id);
      await deleteApiKey(key.id);
    }
  });
});
