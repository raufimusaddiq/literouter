import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { initState, translateResponse } from "../../open-sse/translator/index.js";
import { applyFingerprintTools, restoreToolNames } from "../../open-sse/utils/opencodeFingerprint.js";

const flat = (names) => names.map((name) => ({ type: "function", name }));
const chat = (names) => names.map((name) => ({ type: "function", function: { name } }));
const toolNames = (tools) => tools.map((tool) => tool.name ?? tool.function?.name);
const readSchema = { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] };

function streamRead(format, args, custom) {
  const body = { tools: [{ type: "function", function: { name: "Read", parameters: readSchema } }] };
  const toolNameMap = applyFingerprintTools(body, false);
  const name = body.tools[0].function.name;
  const state = { ...initState(format), provider: "opencode", toolNameMap };
  if (custom) state.customToolNames.add("Read");
  const chunk = (call, finish_reason = null) => ({
    id: "chatcmpl-test", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason }],
  });
  return [
    chunk({ id: "call_1", type: "function", function: { name } }),
    chunk({ function: { arguments: JSON.stringify(args) } }, "tool_calls"),
    null,
  ].flatMap((part) => translateResponse(FORMATS.OPENAI, format, part, state));
}

describe("OpenCode tool contract preservation", () => {
  it("retargets flat and nested allowed_tools while preserving mode and caller subset", () => {
    for (const isFlat of [true, false]) {
      const tools = isFlat ? flat : chat;
      const subset = { mode: "required", tools: tools(["Read", "Write"]) };
      const body = {
        tools: tools(["Read", "Write", "Glob"]),
        tool_choice: { type: "allowed_tools", ...(isFlat ? subset : { allowed_tools: subset }) },
      };
      const map = applyFingerprintTools(body, isFlat);
      const allowed = isFlat ? body.tool_choice : body.tool_choice.allowed_tools;
      expect(allowed.mode).toBe("required");
      expect(toolNames(allowed.tools)).toEqual(["read", "Write"]);
      expect(toolNames(allowed.tools).map((name) => map.get(name) || name)).toEqual(["Read", "Write"]);
      expect(toolNames(subset.tools)).toEqual(["Read", "Write"]);
    }
  });

  it("aliases history calls across Chat, Responses and Claude shapes without mutating caller objects", () => {
    const readCall = { type: "function", function: { name: "Read", arguments: "{}" } };
    const chatBody = { tools: chat(["Read"]), messages: [{ role: "assistant", content: "", tool_calls: [readCall] }] };
    const chatMap = applyFingerprintTools(chatBody, false);
    expect(chatBody.messages[0].tool_calls[0].function.name).toBe("read");
    expect(chatMap.get("read")).toBe("Read");
    expect(readCall.function.name).toBe("Read");

    const fnItem = { type: "function_call", name: "Read", call_id: "c1" };
    const customItem = { type: "custom_tool_call", name: "Read", call_id: "c2" };
    const responsesBody = { tools: flat(["Read"]), input: [fnItem, customItem] };
    const responsesMap = applyFingerprintTools(responsesBody, true);
    expect(responsesBody.input.map((item) => item.name)).toEqual(["read", "read"]);
    expect(fnItem.name).toBe("Read");
    expect(customItem.name).toBe("Read");
    expect(responsesMap.get("read")).toBe("Read");

    const toolUse = { type: "tool_use", id: "t1", name: "Read", input: {} };
    const claudeBody = { tools: flat(["Read"]), messages: [{ role: "assistant", content: [toolUse] }] };
    applyFingerprintTools(claudeBody, true);
    expect(claudeBody.messages[0].content[0].name).toBe("read");
    expect(toolUse.name).toBe("Read");
  });

  it("restores function and custom calls in output, item and event envelopes without mutating input", () => {
    const map = new Map([["read", "Read"]]);
    const outputItem = { type: "function_call", name: "read", call_id: "c1" };
    const customItem = { type: "custom_tool_call", name: "read", call_id: "c2" };
    const payload = { type: "response.completed", response: { output: [outputItem, customItem] } };
    const restored = restoreToolNames(payload, map);
    expect(restored.response.output.map((item) => item.name)).toEqual(["Read", "Read"]);
    expect(payload.response.output[0].name).toBe("read");
    expect(restored.response).not.toBe(payload.response);
    const done = { type: "response.output_item.done", item: customItem };
    const restoredDone = restoreToolNames(done, map);
    expect(restoredDone.item.name).toBe("Read");
    expect(done.item.name).toBe("read");
    const envelope = { event: "response.output_item.done", data: done };
    const restoredEnvelope = restoreToolNames(envelope, map);
    expect(restoredEnvelope.data.item.name).toBe("Read");
    expect(envelope.data.item.name).toBe("read");
    expect(restoreToolNames({ output: [customItem] }, map).output[0].name).toBe("Read");
  });
});

propTest(
  "restoreToolNames restores both Responses call types wherever they appear",
  property(
    gen.constantFrom("function_call", "custom_tool_call"),
    gen.constantFrom("output", "item", "response"),
    (type, location) => {
      const map = new Map([["read", "Read"]]);
      const item = { type, name: "read", call_id: "c1" };
      const payload = location === "output"
        ? { output: [item] }
        : location === "item"
          ? { type: "response.output_item.done", item }
          : { type: "response.completed", response: { output: [item] } };
      const restored = restoreToolNames(payload, map);
      const restoredItem = location === "output"
        ? restored.output[0]
        : location === "item"
          ? restored.item
          : restored.response.output[0];
      expect(restoredItem.name, "restored-name").toBe("Read");
      expect(restoredItem.type, "restored-type").toBe(type);
      expect(item.name, "original-unchanged").toBe("read");
    },
  ),
);

propTest(
  "OpenCode streaming restores names before custom tool detection",
  property(
    gen.constantFrom(true, false),
    gen.string({ minLength: 0, maxLength: 20 }),
    (custom, payload) => {
      const args = custom ? { input: payload } : { file_path: payload };
      const events = streamRead(FORMATS.OPENAI_RESPONSES, args, custom);
      const expectedItem = { name: "Read", type: custom ? "custom_tool_call" : "function_call", call_id: "call_1" };
      const added = events.find((event) => event.event === "response.output_item.added").data.item;
      const done = events.find((event) => event.event === "response.output_item.done").data.item;
      const completed = events.find((event) => event.event === "response.completed").data.response.output;
      expect(added, "added").toMatchObject(expectedItem);
      expect(done, "done").toMatchObject(expectedItem);
      expect(completed.length, "completed-count").toBe(1);
      expect(completed[0], "completed-item").toMatchObject(expectedItem);
      if (custom) expect(done.input, "custom-input").toBe(payload);
      else expect(JSON.parse(done.arguments), "function-args").toEqual({ file_path: payload });
    },
  ),
);
