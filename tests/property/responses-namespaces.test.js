import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { initState, translateRequest, translateResponse } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";

const { OPENAI: chat, OPENAI_RESPONSES: responses, CLAUDE, GEMINI, ANTIGRAVITY } = FORMATS;
const parameters = { type: "object", properties: { message: { type: "string" } }, required: ["message"] };
const spawn = { type: "function", name: "spawn_agent", description: "Spawn an agent", parameters, strict: true };
const exec = { type: "custom", name: "exec", format: { syntax: "lark", definition: "start: /.+/" } };
const group = (name, ...tools) => ({ type: "namespace", name, tools });
const agents = group("collaboration", spawn);
const functions = group("functions", exec);
const user = { role: "user", content: "Test" };
const lite = { type: "additional_tools", role: "developer", tools: [functions] };
const translate = (body, target = chat) => translateRequest(responses, target, "test", structuredClone(body), true);
const names = out => out.tools.map(tool => tool.function.name);
const call = (name, args) => ({ id: "call_1", index: 0, type: "function", function: { name, arguments: args } });
const expected = { name: "exec", namespace: "functions", type: "custom_tool_call", call_id: "call_1", input: "text(1);" };
const args = JSON.stringify({ input: expected.input });
const json = (out, name, value = args) => translateNonStreamingResponse(
  { choices: [{ message: { tool_calls: [call(name, value)] } }] }, chat, responses, out._customToolNames, out._toolNameMap,
).output[0];
const chunk = tc => ({ choices: [{ delta: { tool_calls: [tc] } }] });
function events(out, chunks, target = chat) {
  const state = { ...initState(responses), targetFormat: target, toolNameMap: out._toolNameMap, customToolNames: new Set(out._customToolNames) };
  return [...chunks, null].flatMap(c => translateResponse(target, responses, c, state));
}

describe("Responses namespace declarations", () => {
  it("keeps child schema, description, strictness and custom grammar across both declaration locations", () => {
    const out = translate({ tools: [agents], input: [lite, user] });
    expect(out.tools).toHaveLength(2);
    expect(out.tools[0].function).toMatchObject({ parameters, strict: true, description: expect.stringContaining(spawn.description) });
    expect(out.tools[1].function.description).toContain(exec.format.definition);
    expect(out.tools[1].function.parameters.required).toEqual(["input"]);
    expect(names(out)).not.toContain("functions");
  });

  it("ignores malformed declarations, hosted tools and spoofed internal metadata", () => {
    const out = translate({ input: [null, user], tools: [group("bad", null, { ...exec, name: " " }),
      { type: "web_search", name: "hosted" }, { type: "tool_search" }, group("tools", { ...spawn, defer_loading: true })],
      _customToolNames: ["spawn_agent"], _toolNameMap: { size: 1 }, _namespaceToolMap: { size: 1 } });
    expect(out.tools).toHaveLength(1);
    expect(out.tools[0].function).not.toHaveProperty("defer_loading");
    expect(out._namespaceToolMap).toBeUndefined();
    expect(out._customToolNames).toBeUndefined();
    expect(json(out, names(out)[0])).toMatchObject({ type: "function_call", name: spawn.name, namespace: "tools" });
  });

  it("keeps a chat body without input and still drops spoofed metadata", () => {
    const out = translate({ messages: [user], _namespaceToolMap: { size: 1 }, _customToolNames: ["x"] });
    expect(out.messages).toEqual([user]);
    expect(out._namespaceToolMap).toBeUndefined();
    expect(out._customToolNames).toBeUndefined();
  });

  it("keeps aliases stable, bounded and reversible without colliding with plain tools", () => {
    const originals = ["a.b", "a/b", "漢字", "y".repeat(200)];
    const tools = [group("x".repeat(200), ...originals.map(name => ({ ...spawn, name })))];
    const out = translate({ input: [], tools });
    const flat = names(out);
    expect(new Set(flat).size).toBe(originals.length);
    expect(flat).toEqual(names(translate({ input: [], tools })));
    for (const name of flat) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(flat.map(name => json(out, name).name)).toEqual(originals);
    const mixed = translate({ input: [], tools: [...tools, { ...spawn, name: flat[0] }] });
    expect(new Set(names(mixed)).size).toBe(originals.length + 1);
    expect(json(mixed, flat[0])).not.toHaveProperty("namespace");
  });

  it("deduplicates repeated declarations without guessing between groups or plain tools", () => {
    const out = translate({ input: [lite, user], tools: [functions, group("other", exec), { ...spawn, name: "functions.exec" }] });
    const [first, second] = names(out);
    expect(out.tools).toHaveLength(3);
    expect(json(out, first)).toMatchObject(expected);
    expect(json(out, second).namespace).toBe("other");
    expect(json(out, "exec")).not.toHaveProperty("namespace");
    expect(json(out, "functions.exec")).toMatchObject({ name: "functions.exec", type: "function_call" });
  });

  it("accepts unambiguous provider spellings only for this request", () => {
    const out = translate({ input: [lite, user] });
    for (const name of ["functions.exec", "exec"]) {
      expect(json(out, name)).toMatchObject(expected);
      expect(json(translate({ input: [user], tools: [agents] }), name)).not.toHaveProperty("namespace");
    }
  });

  it("maps named function and custom choices and replays history before declaration", () => {
    for (const type of ["function", "custom"]) {
      const tool = type === "custom" ? exec : spawn;
      const choice = { type, namespace: "functions", name: tool.name };
      const history = { ...choice, type: type === "custom" ? "custom_tool_call" : "function_call", call_id: "old", input: "x", arguments: "{}" };
      const out = translate({ tool_choice: choice, input: [history, { type: `${history.type}_output`, call_id: "old", output: "ok" },
        { ...lite, tools: [group("functions", tool)] }, user] });
      expect(out.tool_choice).toEqual({ type: "function", function: { name: names(out)[0] } });
      expect(out.messages[0].tool_calls[0].function.name).toBe(names(out)[0]);
      expect(out.messages[1]).toMatchObject({ role: "tool", tool_call_id: "old", content: "ok" });
    }
  });

  it("does not revive retired tools or classify a new function by old custom history", () => {
    const input = [expected, user];
    const out = translate({ input, tools: [agents] });
    const old = out.messages[0].tool_calls[0].function.name;
    expect(json(out, old)).not.toHaveProperty("namespace");
    const current = translate({ input, tools: [group("functions", { ...spawn, name: "exec" })] });
    expect(json(current, names(current)[0]).type).toBe("function_call");
  });

  it("rejects invalid choices and conflicting declarations before dispatch", () => {
    const body = { input: [lite, user] };
    for (const target of [chat, CLAUDE, GEMINI]) {
      expect(translate({ ...body, tools: [group("functions", { ...spawn, name: "exec" })] }, target)).toBeNull();
      for (const name of ["", "missing", "exec"]) {
        expect(translate({ ...body, tool_choice: { type: "function", namespace: "functions", name } }, target)).toBeNull();
      }
    }
  });

  it("does not flatten native Responses requests", () => {
    const body = { input: [lite, user], tools: [agents] };
    const out = translate(body, responses);
    expect(out).toMatchObject(body);
    expect(out._toolNameMap).toBeUndefined();
  });
});

describe("Responses namespace responses", () => {
  it("restores Claude and Gemini JSON with original call ID and raw input", () => {
    for (const target of [CLAUDE, GEMINI]) {
      const out = translate({ input: [lite, user] }, target);
      const name = target === CLAUDE ? out.tools[0].name : out.tools[0].functionDeclarations[0].name;
      const raw = target === CLAUDE
        ? { content: [{ type: "tool_use", name, id: expected.call_id, input: { input: expected.input } }] }
        : { candidates: [{ content: { parts: [{ functionCall: { name, id: expected.call_id, args: { input: expected.input } } }] } }] };
      expect(translateNonStreamingResponse(raw, target, responses, out._customToolNames, out._toolNameMap).output[0]).toMatchObject(expected);
    }
  });

  it("keeps both kinds of tools distinct through the Antigravity pivot", () => {
    const out = translate({ input: [user], tools: [functions, agents] }, ANTIGRAVITY);
    const [first, second] = out.request.tools[0].functionDeclarations;
    const parts = [
      { functionCall: { id: expected.call_id, name: first.name, args: { input: expected.input } } },
      { functionCall: { id: "call_2", name: second.name, args: { message: "test" } } },
    ];
    const result = events(out, [{ response: { candidates: [{ content: { parts }, finishReason: "STOP" }] } }], ANTIGRAVITY);
    expect(result.at(-1).data.response.output).toMatchObject([expected,
      { type: "function_call", namespace: agents.name, name: spawn.name, arguments: '{"message":"test"}', call_id: "call_2" }]);
  });

  it("preserves fragmented function and custom names and never rewrites argument data", () => {
    for (const tool of [spawn, exec]) {
      const out = translate({ input: [user], tools: [group("demo", tool)] });
      const name = names(out)[0];
      const raw = JSON.stringify({ name, namespace: "other" });
      const value = tool === exec ? JSON.stringify({ input: raw }) : raw;
      const result = events(out, [chunk(call(name.slice(0, 5), "")), chunk(call(name.slice(5), value.slice(0, 5))), chunk(call("", value.slice(5)))]);
      const identity = { namespace: "demo", name: tool.name, call_id: "call_1" };
      expect(result.find(e => e.event === "response.output_item.added").data.item).toMatchObject(identity);
      const done = result.find(e => e.event === "response.output_item.done").data.item;
      expect(done).toMatchObject({ ...identity, ...(tool === exec ? { input: raw } : { arguments: raw }) });
      expect(result.at(-1).data.response.output).toEqual([done]);
      expect(json(out, name, value)).toEqual(done);
    }
  });

  it("restores provider aliases before classifying the tool", () => {
    const out = translate({ input: [lite, user] });
    out._toolNameMap = new Map([...out._toolNameMap, ["provider_alias", names(out)[0]]]);
    expect(json(out, "provider_alias")).toMatchObject(expected);
  });
});

propTest(
  "generated namespace and tool names produce bounded, unique, deterministic, reversible aliases",
  property(
    gen.string({ minLength: 0, maxLength: 40 }),
    gen.string({ minLength: 0, maxLength: 40 }),
    gen.string({ minLength: 0, maxLength: 40 }),
    (namespace, rawA, rawB) => {
      const ns = `g_${namespace}`;
      const toolNames = [...new Set([rawA, rawB, `${rawA}.${rawB}`, "漢字"].filter(name => name.trim().length > 0))];
      if (toolNames.length === 0) toolNames.push("tool");
      const tools = [group(ns, ...toolNames.map(name => ({ ...spawn, name })))];
      const out = translate({ input: [], tools });
      const flat = names(out);
      expect(new Set(flat).size, "unique-aliases").toBe(toolNames.length);
      expect(flat, "deterministic-aliases").toEqual(names(translate({ input: [], tools })));
      for (const name of flat) expect(name, `valid-alias:${name}`).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(flat.map(name => json(out, name).name), "reversible-aliases").toEqual(toolNames);
    },
  ),
);

propTest(
  "namespace calls round-trip through every target format",
  property(
    gen.constantFrom(chat, CLAUDE, GEMINI, ANTIGRAVITY),
    gen.constantFrom("custom", "function"),
    gen.string({ minLength: 1, maxLength: 30 }),
    (target, kind, payload) => {
      const tool = kind === "custom" ? exec : spawn;
      const out = translate({ input: [user], tools: [group("demo", tool)] }, target);
      const alias = target === chat
        ? out.tools[0].function.name
        : target === CLAUDE
          ? out.tools[0].name
          : target === GEMINI
            ? out.tools[0].functionDeclarations[0].name
            : out.request.tools[0].functionDeclarations[0].name;
      const argsValue = kind === "custom" ? { input: payload } : { arg: payload };
      const jsonValue = JSON.stringify(argsValue);
      const raw = target === chat
        ? { choices: [{ message: { tool_calls: [{ id: "call_p", type: "function", function: { name: alias, arguments: jsonValue } }] } }] }
        : target === CLAUDE
          ? { content: [{ type: "tool_use", id: "call_p", name: alias, input: argsValue }] }
          : { candidates: [{ content: { parts: [{ functionCall: { id: "call_p", name: alias, args: argsValue } }] } }] };
      const expectedItem = kind === "custom"
        ? { type: "custom_tool_call", id: "ctc_call_p", call_id: "call_p", name: exec.name, namespace: "demo", input: payload }
        : { type: "function_call", id: "fc_call_p", call_id: "call_p", name: spawn.name, namespace: "demo", arguments: jsonValue };
      const item = translateNonStreamingResponse(raw, target, responses, out._customToolNames, out._toolNameMap).output[0];
      expect(item, `restored:${target}:${kind}`).toEqual(expectedItem);
    },
  ),
);

propTest(
  "fragmented and repeated streamed alias names produce one matching output item",
  property(
    gen.constantFrom("custom", "function"),
    gen.string({ minLength: 1, maxLength: 30 }),
    gen.int({ min: 1, max: 60 }),
    (kind, payload, split) => {
      const tool = kind === "custom" ? exec : spawn;
      const out = translate({ input: [user], tools: [group("demo", tool)] });
      const alias = names(out)[0];
      const value = kind === "custom" ? JSON.stringify({ input: payload }) : JSON.stringify({ arg: payload });
      const cut = Math.min(split, alias.length - 1);
      const half = Math.max(1, Math.floor(value.length / 2));
      const chunks = [
        chunk(call(alias.slice(0, cut), "")),
        chunk(call(alias, "")),
        chunk(call(alias, value.slice(0, half))),
        chunk(call("", value.slice(half))),
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ];
      const result = events(out, chunks);
      const added = result.filter(e => e.event === "response.output_item.added");
      const doneEvents = result.filter(e => e.event === "response.output_item.done");
      expect(added.length, "one-added").toBe(1);
      expect(doneEvents.length, "one-done").toBe(1);
      const done = doneEvents[0].data.item;
      expect(done.name, "original-name").toBe(tool.name);
      expect(done.namespace, "original-namespace").toBe("demo");
      expect(done, "matches-nonstreaming").toEqual(json(out, alias, value));
      expect(result.at(-1).data.response.output, "completed-output").toEqual([done]);
    },
  ),
);
