import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  createApiKey,
  createCombo,
  createProviderNode,
  deleteApiKey,
  deleteCombo,
  deleteProviderNode,
  flushUsageQueue,
  saveRequestUsage,
  updateApiKey,
} from "../../src/lib/db/index.js";
import { getAdapter } from "../../src/lib/db/driver.js";
import { noteBudgetSpend, noteLimitSpend } from "../../src/lib/db/repos/keyBudgetRepo.js";
import { flagUnrecordedUsage } from "../../src/lib/db/repos/usageRepo.js";
import { POST } from "../../src/app/api/models/test/route.js";
import { _resetChatAdmissions, acquireChatAdmission } from "../../src/sse/services/chatAdmission.js";
import { enforceKeyAccess, isRestrictedKeyModelAllowed } from "../../src/sse/services/keyAccess.js";

const cleanup = { keys: [], nodes: [], combos: [] };
const originalFetch = global.fetch;

afterEach(async () => {
  global.fetch = originalFetch;
  _resetChatAdmissions();
  for (const id of cleanup.combos.splice(0)) await deleteCombo(id);
  for (const id of cleanup.keys.splice(0)) await deleteApiKey(id);
  for (const id of cleanup.nodes.splice(0)) await deleteProviderNode(id);
});

async function restrictedKey(name, allow, isActive = true) {
  const key = await createApiKey(name, "test-machine");
  cleanup.keys.push(key.id);
  await updateApiKey(key.id, { access: { restricted: true, allow }, isActive });
  return key;
}

async function activeKey(name, limits) {
  const key = await createApiKey(name, "test-machine", limits);
  cleanup.keys.push(key.id);
  return key;
}

describe("model test key selection", () => {
  it("selects an active key that allows the compatible provider prefix for a stored model ID", async () => {
    const suffix = crypto.randomUUID();
    const prefix = `custom-${suffix}`;
    const node = await createProviderNode({ id: `compatible-${suffix}`, type: "openai-compatible", prefix });
    cleanup.nodes.push(node.id);
    await restrictedKey(`unrelated-${suffix}`, ["openai/gpt-4o"]);
    await restrictedKey(`inactive-${suffix}`, [`${prefix}/model`], false);
    const compatible = await restrictedKey(`compatible-${suffix}`, [`${prefix}/model`]);

    const calls = [];
    global.fetch = async (_url, options) => {
      calls.push(options);
      if (options.headers.Authorization === `Bearer ${compatible.key}`) {
        return Response.json({ choices: [{ message: { content: "OK" } }] });
      }
      return Response.json({ error: { message: "Model is not allowed" } }, { status: 403 });
    };

    const response = await POST(new Request("http://localhost/api/models/test", {
      method: "POST",
      body: JSON.stringify({ model: `${prefix}/model` }),
    }));

    expect(await response.json()).toMatchObject({ ok: true });
    expect(calls[0].headers.Authorization).toBe(`Bearer ${compatible.key}`);
  });

  it("matches the chat context marker after stripping it before key selection", async () => {
    const suffix = crypto.randomUUID();
    const prefix = `custom-${suffix}`;
    const node = await createProviderNode({ id: `compatible-${suffix}`, type: "openai-compatible", prefix });
    cleanup.nodes.push(node.id);
    const marker = await restrictedKey(`marker-${suffix}`, [`${prefix}/model[1m]`]);
    const base = await restrictedKey(`base-${suffix}`, [`${prefix}/model`]);

    const calls = [];
    global.fetch = async (_url, options) => {
      calls.push(options);
      if (options.headers.Authorization === `Bearer ${base.key}`) {
        return Response.json({ choices: [{ message: { content: "OK" } }] });
      }
      return Response.json({ error: { message: "Model is not allowed" } }, { status: 403 });
    };

    const response = await POST(new Request("http://localhost/api/models/test", {
      method: "POST",
      body: JSON.stringify({ model: `${prefix}/model[1m]` }),
    }));

    expect(await response.json()).toMatchObject({ ok: true });
    expect(calls[0].headers.Authorization).toBe(`Bearer ${base.key}`);
    expect(marker.key).not.toBe(base.key);
  });

  it("allows restricted combos by combo name and keeps model permission checks intact", async () => {
    const suffix = crypto.randomUUID();
    const comboName = `combo-${suffix}`;
    const combo = await createCombo({ name: comboName, models: ["openai/gpt-4o"] });
    cleanup.combos.push(combo.id);
    const ctx = { keyId: null, keyName: `combo-key-${suffix}`, restricted: true, allow: [comboName] };

    expect(await isRestrictedKeyModelAllowed(ctx, comboName)).toBe(true);
    expect(await isRestrictedKeyModelAllowed(ctx, "openai/gpt-4o")).toBe(false);
    expect(await enforceKeyAccess(ctx, comboName)).toBeNull();
    const denied = await enforceKeyAccess(ctx, "openai/gpt-4o");
    expect(denied?.status).toBe(403);
  });

  it("skips expired, inactive, exhausted and invalid keys", async () => {
    const suffix = randomUUID();
    await activeKey(`expired-${suffix}`, { expiresAt: new Date(Date.now() - 60_000).toISOString() });
    const inactive = await activeKey(`inactive-${suffix}`);
    await updateApiKey(inactive.id, { isActive: false });
    const limit = await activeKey(`limit-${suffix}`, { limit: { type: "tokens", value: 1, reset: "never" } });
    noteLimitSpend({ keyId: limit.id, tokens: 1, cost: 0 });
    const budget = await activeKey(`budget-${suffix}`);
    await updateApiKey(budget.id, { budget: { period: "day", maxTokens: 1 } });
    noteBudgetSpend({ keyId: budget.id, tokens: 1, cost: 0 });
    const invalidLimit = await activeKey(`invalid-limit-${suffix}`);
    await updateApiKey(invalidLimit.id, { limit: { type: "tokens", value: -1, reset: "never" } });
    const invalidBudget = await activeKey(`invalid-budget-${suffix}`);
    await updateApiKey(invalidBudget.id, { budget: { period: "week", maxTokens: 10 } });
    const good = await activeKey(`good-${suffix}`);

    const calls = [];
    global.fetch = async (_url, options) => {
      calls.push(options);
      if (options.headers.Authorization === `Bearer ${good.key}`) {
        return Response.json({ choices: [{ message: { content: "OK" } }] });
      }
      return Response.json({ error: { message: "denied" } }, { status: 403 });
    };

    const response = await POST(new Request("http://localhost/api/models/test", {
      method: "POST",
      body: JSON.stringify({ model: "openai/gpt-4o" }),
    }));

    expect(await response.json()).toMatchObject({ ok: true });
    expect(calls[0].headers.Authorization).toBe(`Bearer ${good.key}`);
  });

  it("skips busy and accounting-degraded keys", async () => {
    const suffix = randomUUID();
    const busy = await activeKey(`busy-${suffix}`);
    await updateApiKey(busy.id, { budget: { period: "day", maxTokens: 1000 } });
    const admission = acquireChatAdmission({
      keyId: busy.id,
      keyName: busy.name,
      budget: { period: "day", maxTokens: 1000 },
      limit: null,
    }, {});
    const degraded = await activeKey(`degraded-${suffix}`);
    const degradeEvent = randomUUID();
    const degradeModel = `degrade-${suffix}`;
    flagUnrecordedUsage(degraded.id, degradeEvent);
    const good = await activeKey(`good-${suffix}`);

    try {
      const calls = [];
      global.fetch = async (_url, options) => {
        calls.push(options);
        if (options.headers.Authorization === `Bearer ${good.key}`) {
          return Response.json({ choices: [{ message: { content: "OK" } }] });
        }
        return Response.json({ error: { message: "denied" } }, { status: 403 });
      };

      const response = await POST(new Request("http://localhost/api/models/test", {
        method: "POST",
        body: JSON.stringify({ model: "openai/gpt-4o" }),
      }));

      expect(await response.json()).toMatchObject({ ok: true });
      expect(calls[0].headers.Authorization).toBe(`Bearer ${good.key}`);
    } finally {
      await admission.lease?.finish({ waitAccounting: false });
      await saveRequestUsage({
        eventId: degradeEvent,
        keyId: degraded.id,
        provider: "audit-provider",
        model: degradeModel,
        tokens: { prompt_tokens: 1, completion_tokens: 1 },
      });
      await flushUsageQueue({ drainAll: true, force: true });
      const adapter = await getAdapter();
      adapter.run(`DELETE FROM usageHistory WHERE model = ?`, [degradeModel]);
    }
  });

  it("prefers a usable unrestricted key and falls back to a permitted restricted key", async () => {
    const suffix = randomUUID();
    const prefix = `custom-${suffix}`;
    const node = await createProviderNode({ id: `compatible-${suffix}`, type: "openai-compatible", prefix });
    cleanup.nodes.push(node.id);
    const permitted = await restrictedKey(`permitted-${suffix}`, [`${prefix}/model`]);
    await activeKey(`expired-unrestricted-${suffix}`, { expiresAt: new Date(Date.now() - 60_000).toISOString() });

    let calls = [];
    const respondWith = (expected) => {
      global.fetch = async (_url, options) => {
        calls.push(options);
        if (options.headers.Authorization === `Bearer ${expected}`) {
          return Response.json({ choices: [{ message: { content: "OK" } }] });
        }
        return Response.json({ error: { message: "denied" } }, { status: 403 });
      };
    };

    respondWith(permitted.key);
    let response = await POST(new Request("http://localhost/api/models/test", {
      method: "POST",
      body: JSON.stringify({ model: `${prefix}/model` }),
    }));
    expect(await response.json()).toMatchObject({ ok: true });
    expect(calls[0].headers.Authorization).toBe(`Bearer ${permitted.key}`);

    const unrestricted = await activeKey(`unrestricted-${suffix}`);
    calls = [];
    respondWith(unrestricted.key);
    response = await POST(new Request("http://localhost/api/models/test", {
      method: "POST",
      body: JSON.stringify({ model: `${prefix}/model` }),
    }));
    expect(await response.json()).toMatchObject({ ok: true });
    expect(calls[0].headers.Authorization).toBe(`Bearer ${unrestricted.key}`);
  });

  it("keeps keyless probes when there are no configured keys", async () => {
    const calls = [];
    global.fetch = async (_url, options) => {
      calls.push(options);
      return Response.json({ choices: [{ message: { content: "OK" } }] });
    };
    const response = await POST(new Request("http://localhost/api/models/test", {
      method: "POST",
      body: JSON.stringify({ model: "openai/gpt-4o" }),
    }));
    expect(await response.json()).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.Authorization).toBeUndefined();
  });

  it("fails locally when all configured keys are blocked", async () => {
    const suffix = randomUUID();
    const prefix = `custom-${suffix}`;
    const node = await createProviderNode({ id: `compatible-${suffix}`, type: "openai-compatible", prefix });
    cleanup.nodes.push(node.id);
    await activeKey(`expired-unrestricted-${suffix}`, { expiresAt: new Date(Date.now() - 60_000).toISOString() });
    await restrictedKey(`denied-${suffix}`, [`${prefix}/other`]);

    const calls = [];
    global.fetch = async (_url, options) => {
      calls.push(options);
      if (!options.headers.Authorization) {
        return Response.json({ choices: [{ message: { content: "OK" } }] });
      }
      return Response.json({ error: { message: "Model is not allowed" } }, { status: 403 });
    };

    const response = await POST(new Request("http://localhost/api/models/test", {
      method: "POST",
      body: JSON.stringify({ model: `${prefix}/model` }),
    }));

    expect(await response.json()).toMatchObject({ ok: false, status: 403 });
    expect(calls).toHaveLength(0);
  });
});
