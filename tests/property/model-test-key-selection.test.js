import { afterEach, describe, expect, it } from "bun:test";
import {
  createApiKey,
  createCombo,
  createProviderNode,
  deleteApiKey,
  deleteCombo,
  deleteProviderNode,
  updateApiKey,
} from "../../src/lib/db/index.js";
import { POST } from "../../src/app/api/models/test/route.js";
import { enforceKeyAccess, isRestrictedKeyModelAllowed } from "../../src/sse/services/keyAccess.js";

const cleanup = { keys: [], nodes: [], combos: [] };
const originalFetch = global.fetch;

afterEach(async () => {
  global.fetch = originalFetch;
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
});
