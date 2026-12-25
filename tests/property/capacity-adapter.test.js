import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  CAPABILITY_TIER,
  augmentModelsWithCapacityAdapter,
  createCapabilityRanker,
  stripHistoryForContext,
  withCapacityAdapterStripping,
} from "../../open-sse/services/capacityAdapter.js";
import { handleComboChat, reorderByCapabilities } from "../../open-sse/services/combo.js";

const TINY_PNG = "data:image/png;base64,iVBORw0KGgo=";
const HARD = new Set(["vision", "pdf", "audioInput", "videoInput"]);
const LEAF_CAPS = {
  "gemini/gemini-4-hydrogen": { vision: true, pdf: true, audioInput: true, videoInput: true, search: true },
  "kr/auto": { vision: true },
  "deepseek/deepseek-chat": {},
};

function openaiHistory(turns) {
  const messages = [
    { role: "system", content: "system prompt" },
    { role: "user", content: "start" },
  ];
  for (let i = 0; i < turns; i++) {
    const id = `call_${i}`;
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name: "exec", arguments: JSON.stringify({ cmd: "echo " + "a".repeat(40) }) } }],
    });
    messages.push({ role: "tool", tool_call_id: id, content: "out " + "x".repeat(200) });
  }
  messages.push({
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_final", type: "function", function: { name: "view_image", arguments: "{}" } }],
  });
  messages.push({
    role: "tool",
    tool_call_id: "call_final",
    content: [{ type: "text", text: "loaded" }, { type: "image_url", image_url: { url: TINY_PNG } }],
  });
  messages.push({
    role: "user",
    content: [{ type: "text", text: "describe" }, { type: "image_url", image_url: { url: TINY_PNG } }],
  });
  return messages;
}

function claudeHistory(turns) {
  const messages = [{ role: "user", content: "start" }];
  for (let i = 0; i < turns; i++) {
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `toolu_${i}`, name: "bash", input: { cmd: "echo " + "a".repeat(40) } }],
    });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: "res " + "b".repeat(200) }],
    });
  }
  messages.push({
    role: "assistant",
    content: [{ type: "tool_use", id: "toolu_final", name: "view_image", input: { path: "/tmp/a.png" } }],
  });
  messages.push({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_final", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] }],
  });
  return { system: "sys", messages };
}

function responsesHistory(turns) {
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }];
  for (let i = 0; i < turns; i++) {
    input.push({ type: "reasoning", summary: [{ type: "summary_text", text: "think " + "z".repeat(40) }] });
    input.push({ type: "function_call", call_id: `call_${i}`, name: "exec", arguments: "{}" });
    input.push({ type: "function_call_output", call_id: `call_${i}`, output: "out " + "y".repeat(200) });
  }
  input.push({ type: "reasoning", summary: [{ type: "summary_text", text: "view image" }] });
  input.push({ type: "function_call", call_id: "call_final", name: "view_image", arguments: "{}" });
  input.push({ type: "function_call_output", call_id: "call_final", output: [{ type: "input_image", image_url: TINY_PNG }] });
  input.push({ type: "message", role: "user", content: [{ type: "input_text", text: "describe" }, { type: "input_image", image_url: TINY_PNG }] });
  return { instructions: "sys", input };
}

function geminiHistory(turns) {
  const contents = [{ role: "user", parts: [{ text: "start" }] }];
  for (let i = 0; i < turns; i++) {
    contents.push({ role: "model", parts: [{ functionCall: { name: "exec", args: { i } } }] });
    contents.push({ role: "user", parts: [{ functionResponse: { name: "exec", response: { out: "x".repeat(200) } } }] });
  }
  contents.push({ role: "model", parts: [{ functionCall: { name: "view_image", args: {} } }] });
  contents.push({ role: "user", parts: [{ functionResponse: { name: "view_image", response: { image: TINY_PNG } } }] });
  contents.push({ role: "user", parts: [{ text: "describe" }, { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] });
  return { contents };
}

function makeBody(shape, turns) {
  if (shape === "openai") return { model: "test/model", messages: openaiHistory(turns) };
  if (shape === "claude") return claudeHistory(turns);
  if (shape === "responses") return responsesHistory(turns);
  return geminiHistory(turns);
}

function assertPaired(shape, out) {
  if (shape === "openai") {
    const callIds = new Set();
    const resultIds = new Set();
    for (const msg of out.messages) {
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) callIds.add(tc.id);
      }
      if (msg.role === "tool") {
        expect(callIds.has(msg.tool_call_id), `openai-orphan:${msg.tool_call_id}`).toBe(true);
        resultIds.add(msg.tool_call_id);
      }
    }
    for (const msg of out.messages) {
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) expect(resultIds.has(tc.id), `openai-missing-result:${tc.id}`).toBe(true);
      }
    }
    expect(callIds.has("call_final"), "openai-final-call").toBe(true);
    expect(resultIds.has("call_final"), "openai-final-result").toBe(true);
  } else if (shape === "claude") {
    const useIds = new Set();
    const resultIds = new Set();
    for (const msg of out.messages) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block.type === "tool_use") useIds.add(block.id);
        if (block.type === "tool_result") {
          expect(useIds.has(block.tool_use_id), `claude-orphan:${block.tool_use_id}`).toBe(true);
          resultIds.add(block.tool_use_id);
        }
      }
    }
    for (const id of useIds) expect(resultIds.has(id), `claude-missing-result:${id}`).toBe(true);
    expect(useIds.has("toolu_final"), "claude-final-use").toBe(true);
    expect(resultIds.has("toolu_final"), "claude-final-result").toBe(true);
  } else if (shape === "responses") {
    const callIds = new Set();
    const resultIds = new Set();
    for (const item of out.input) {
      if (item.type === "function_call") callIds.add(item.call_id);
      if (item.type === "function_call_output") {
        expect(callIds.has(item.call_id), `responses-orphan:${item.call_id}`).toBe(true);
        resultIds.add(item.call_id);
      }
    }
    for (const id of callIds) expect(resultIds.has(id), `responses-missing-result:${id}`).toBe(true);
    expect(callIds.has("call_final"), "responses-final-call").toBe(true);
    expect(resultIds.has("call_final"), "responses-final-result").toBe(true);
  } else {
    let pendingCall = false;
    let finalCall = false;
    let finalResponse = false;
    for (const item of out.contents) {
      const parts = Array.isArray(item.parts) ? item.parts : [];
      if (item.role === "model") pendingCall = parts.some((p) => p?.functionCall);
      if (parts.some((p) => p?.functionCall?.name === "view_image")) finalCall = true;
      if (parts.some((p) => p?.functionResponse)) {
        expect(pendingCall, "gemini-orphan-response").toBe(true);
        if (parts.some((p) => p?.functionResponse?.name === "view_image")) finalResponse = true;
        pendingCall = false;
      }
    }
    expect(finalCall, "gemini-final-call").toBe(true);
    expect(finalResponse, "gemini-final-response").toBe(true);
  }
}

describe("capacity adapter history trimming", () => {
  it("leaves under-budget bodies untouched in every shape", () => {
    for (const shape of ["openai", "claude", "responses", "gemini"]) {
      const body = makeBody(shape, 4);
      expect(stripHistoryForContext(body, 1_000_000), shape).toBe(body);
    }
  });

  const SHAPE = gen.constantFrom("openai", "claude", "responses", "gemini");
  const TURNS = gen.int({ min: 0, max: 20 });
  const WINDOW = gen.int({ min: 400, max: 3000 });

  propTest(
    "trimming keeps tool calls and results paired in every shape",
    property(SHAPE, TURNS, WINDOW, (shape, turns, window) => {
      const body = makeBody(shape, turns);
      const out = stripHistoryForContext(body, window);
      const key = shape === "openai" || shape === "claude" ? "messages" : shape === "responses" ? "input" : "contents";
      expect(Array.isArray(out[key]), `array:${shape}`).toBe(true);
      assertPaired(shape, out);
    }),
  );

  it("strips adapter history using the resolved alias window and keeps tool pairs", () => {
    const body = {
      messages: [
        { role: "system", content: "s".repeat(650000) },
        { role: "user", content: "start" },
        ...openaiHistory(1).slice(2),
      ],
    };
    let seen = null;
    const wrapped = withCapacityAdapterStripping((b, m) => {
      seen = { b, m };
      return new Response("ok");
    }, ["kr/gpt-5.6-sol"]);
    const response = wrapped(body, "kr/gpt-5.6-sol");
    expect(response.ok).toBe(true);
    expect(seen.m).toBe("kr/gpt-5.6-sol");
    expect(seen.b).toBe(body);
    const small = { messages: openaiHistory(20) };
    const out = stripHistoryForContext(small, 1000);
    expect(out.messages.length).toBeLessThan(small.messages.length);
    assertPaired("openai", out);
  });
});

describe("nested combo capability ranking", () => {
  const wrapper = "wrapper-pool";
  const direct = "gemini/gemini-4-hydrogen";
  const members = ["gemini-wrapper/gemini-4-hydrogen-medium", "gw-other/gemini-4-hydrogen-medium"];
  const lookup = { [wrapper]: members, outer: [wrapper] };

  it("keeps a capable nested combo first for every hard capability", () => {
    for (const cap of ["audioInput", "vision", "pdf", "videoInput"]) {
      const models = ["outer", direct];
      expect(reorderByCapabilities(models, new Set([cap]), lookup), cap).toEqual(models);
    }
  });

  it("promotes a capable nested combo over an incompatible model", () => {
    expect(reorderByCapabilities(["deepseek/deepseek-chat", wrapper], new Set(["audioInput"]), lookup))
      .toEqual([wrapper, "deepseek/deepseek-chat"]);
  });

  it("requires all hard capabilities on one reachable leaf", () => {
    const mixed = { mixed: ["gemini/gemini-2.5-flash", "anthropic/claude-sonnet-4.6"] };
    expect(reorderByCapabilities(["mixed", direct], new Set(["audioInput", "pdf"]), mixed))
      .toEqual([direct, "mixed"]);
  });

  it("ignores recursive cycles and keeps reachable leaves", () => {
    const cyclic = { a: ["b"], b: ["a"], c: ["c", ...members] };
    expect(reorderByCapabilities(["a", "c", direct], new Set(["audioInput"]), cyclic))
      .toEqual(["c", direct, "a"]);
  });

  it("does not infer capabilities from a combo name", () => {
    const named = "gemini-4-hydrogen";
    expect(reorderByCapabilities([named, direct], new Set(["audioInput"]), { [named]: ["deepseek/deepseek-chat"] }))
      .toEqual([direct, named]);
  });

  it("resolves provider aliases for nested members", () => {
    const models = [wrapper, direct];
    expect(reorderByCapabilities(models, new Set(["vision"]), { [wrapper]: ["kr/auto"] })).toBe(models);
  });

  it("scores shared subtrees once", () => {
    const tree = { pool: ["deepseek/deepseek-chat"] };
    let root = "pool";
    for (let i = 0; i < 12; i++) {
      tree[`left-${i}`] = [root];
      tree[`right-${i}`] = [root];
      root = `group-${i}`;
      tree[root] = [`left-${i}`, `right-${i}`];
    }
    let reads = 0;
    Object.defineProperty(tree, "pool", {
      get() {
        reads += 1;
        return ["deepseek/deepseek-chat"];
      },
    });
    expect(reorderByCapabilities([root, direct], new Set(["audioInput"]), tree)).toEqual([direct, root]);
    expect(reads, "shared-subtree-reads").toBe(1);
  });

  it("leaves text-only routing untouched", () => {
    const models = [wrapper, direct];
    expect(reorderByCapabilities(models, new Set(), lookup)).toBe(models);
  });

  it("does not add an adapter when a nested combo has a capable leaf", () => {
    const settings = { capacityAdapter: { audioInput: { enabled: true, models: ["gemini/gemini-4-hydrogen"] } } };
    const models = ["outer"];
    const rank = createCapabilityRanker(new Set(["audioInput"]), {
      outer: ["pool"],
      pool: ["kr/auto", "gemini/gemini-4-hydrogen"],
    });
    expect(augmentModelsWithCapacityAdapter(models, new Set(["audioInput"]), settings, rank)).toBe(models);
  });

  it("adds an adapter only when no reachable leaf supports all hard capabilities", () => {
    const settings = { capacityAdapter: { audioInput: { enabled: true, models: ["gemini/gemini-4-hydrogen"] } } };
    const models = ["outer"];
    const rank = createCapabilityRanker(new Set(["audioInput"]), {
      outer: ["pool"],
      pool: ["deepseek/deepseek-chat"],
    });
    expect(augmentModelsWithCapacityAdapter(models, new Set(["audioInput"]), settings, rank))
      .toEqual(["gemini/gemini-4-hydrogen", "outer"]);
  });

  const CAP = gen.constantFrom("vision", "pdf", "audioInput", "videoInput", "search");
  const CAPS = gen.array(CAP, { minLength: 1, maxLength: 4 });
  const LEAF = gen.constantFrom(...Object.keys(LEAF_CAPS));
  const LEAVES = gen.array(LEAF, { minLength: 1, maxLength: 4 });

  propTest(
    "a nested combo ranks as its best reachable leaf",
    property(CAPS, LEAVES, (caps, leaves) => {
      const required = new Set(caps);
      const hard = [...required].filter((cap) => HARD.has(cap));
      const soft = [...required].filter((cap) => !HARD.has(cap));
      const expected = Math.min(...leaves.map((leaf) => {
        const leafCaps = LEAF_CAPS[leaf];
        if (!hard.every((cap) => leafCaps[cap] === true)) return CAPABILITY_TIER.UNSUPPORTED;
        return soft.every((cap) => leafCaps[cap] === true) ? CAPABILITY_TIER.FULL : CAPABILITY_TIER.HARD_ONLY;
      }));
      const tierOf = createCapabilityRanker(required, { inner: leaves });
      expect(tierOf("inner"), `tier:${[...required].join(",")}:${leaves.join(",")}`).toBe(expected);
    }),
  );

  it("defers unsupported nested fallbacks behind capable siblings", async () => {
    const log = { info() {}, warn() {}, error() {}, debug() {} };
    const body = {
      messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "AA==", format: "wav" } }] }],
    };
    const nested = { pool: ["primary/gemini-4-hydrogen", "text/deepseek-chat"] };
    const fail = () => new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503 });

    async function run(backupFails) {
      const seen = [];
      const handle = async (b, model, meta) => {
        seen.push(model);
        if (model === "pool") {
          return handleComboChat({
            body: b,
            models: nested.pool,
            comboName: "pool-test",
            comboStrategy: "fallback",
            comboLookup: nested,
            preContentFailover: true,
            deferUnsupported: typeof meta === "function" ? meta : meta?.defer || null,
            log,
            handleSingleModel: async (_body, m) => {
              seen.push(m);
              return m === "text/deepseek-chat" ? new Response("ok") : fail();
            },
          });
        }
        if (model === "backup/gemini-4-hydrogen" && backupFails) return fail();
        return new Response("ok");
      };
      const response = await handleComboChat({
        body,
        models: ["pool", "backup/gemini-4-hydrogen"],
        comboName: "outer-test",
        comboStrategy: "fallback",
        comboLookup: nested,
        preContentFailover: true,
        log,
        handleSingleModel: handle,
      });
      return { seen, ok: response.ok };
    }

    const first = await run(false);
    expect(first.ok).toBe(true);
    expect(first.seen).toEqual(["pool", "primary/gemini-4-hydrogen", "backup/gemini-4-hydrogen"]);

    const second = await run(true);
    expect(second.ok).toBe(true);
    expect(second.seen).toEqual(["pool", "primary/gemini-4-hydrogen", "backup/gemini-4-hydrogen", "text/deepseek-chat"]);
  });
});
