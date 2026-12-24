import { describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { ChatgptExecutor } from "../../open-sse/executors/chatgpt.js";

const CREDENTIALS = { connectionId: "conn-1", rawHeaders: {} };
const FN = (name) => ({ type: "function", name, parameters: { type: "object", properties: {} } });
const TOOL = gen.oneOf(
  gen.record({ type: gen.constantFrom("function", "custom"), name: gen.string({ minLength: 1, maxLength: 8 }) }),
  gen.record({ type: gen.constantFrom("web_search", "web_search_preview") }),
  gen.record({ type: gen.constantFrom("tool_search", "image_generation", "code_interpreter", "local_shell") }),
  gen.record({
    type: gen.constantFrom("namespace"),
    name: gen.string({ minLength: 1, maxLength: 8 }),
    tools: gen.array(gen.record({ type: gen.constantFrom("function", "custom"), name: gen.string({ minLength: 1, maxLength: 8 }) }), { maxLength: 3 }),
  }),
);

describe("ChatGPT Plan tool sanitization", () => {
  it("strips unsupported tool types instead of failing the request", () => {
    const body = new ChatgptExecutor().transformRequest("gpt-6.3-astra", {
      input: "hello",
      tools: [
        FN("read_file"),
        { type: "web_search" },
        { type: "tool_search", execution: "sync" },
        { type: "image_generation" },
        { type: "code_interpreter" },
        { type: "custom", name: "freeform" },
      ],
    }, true, CREDENTIALS);

    expect(body.tools).toEqual([{ type: "web_search" }]);
    const additional = body.input.find((item) => item.type === "additional_tools");
    expect(additional.tools.map((tool) => `${tool.type}:${tool.name}`)).toEqual([
      "function:read_file",
      "custom:freeform",
    ]);
    expect(body.input.some((item) => item.type === "additional_tools" && item.tools.some((tool) => tool.type === "tool_search"))).toBe(false);
    expect(body.input.at(-1).role).toBe("user");
  });

  it("flattens namespace wrappers and moves their client tools into additional_tools", () => {
    const body = new ChatgptExecutor().transformRequest("gpt-6.3-astra", {
      input: "hello",
      tools: [
        {
          type: "namespace",
          name: "workspace",
          tools: [FN("list_files"), { type: "custom", name: "note" }],
        },
        { type: "web_search_preview" },
      ],
    }, true, CREDENTIALS);

    expect(body.tools).toEqual([{ type: "web_search_preview" }]);
    const additional = body.input.find((item) => item.type === "additional_tools");
    expect(additional.tools.map((tool) => tool.name)).toEqual(["list_files", "note"]);
    expect(body.tools.some((tool) => tool.type === "namespace")).toBe(false);
  });

  it("filters unsupported tools inside existing additional_tools input items", () => {
    const body = new ChatgptExecutor().transformRequest("gpt-6.3-astra", {
      input: [
        {
          type: "additional_tools",
          role: "developer",
          tools: [
            FN("keep_me"),
            { type: "local_shell" },
            { type: "namespace", name: "ns", tools: [FN("nested")] },
          ],
        },
        { type: "message", role: "system", content: "be brief" },
        { type: "message", role: "user", content: "hello" },
      ],
    }, true, CREDENTIALS);

    expect(body.input[0].tools.map((tool) => tool.name)).toEqual(["keep_me", "nested"]);
    expect(body.input[1].role).toBe("developer");
  });

  it("rejects malformed tools with a validation error rather than a TypeError", () => {
    for (const tools of ["nope", [null], [{ type: "namespace", tools: [42] }]]) {
      expect(() => new ChatgptExecutor().transformRequest("gpt-6.3-astra", { input: "hi", tools }, true, CREDENTIALS))
        .toThrow("Invalid ChatGPT tools.");
    }
  });

  it("cleans tool_choice that names a removed tool and drops required when no tools remain", () => {
    const named = new ChatgptExecutor().transformRequest("gpt-6.3-astra", {
      input: "hi",
      tools: [{ type: "web_search" }, { type: "tool_search", name: "search" }],
      tool_choice: { type: "function", name: "search" },
    }, true, CREDENTIALS);
    expect(named.tool_choice).toBeUndefined();
    expect(named.tools).toEqual([{ type: "web_search" }]);

    const empty = new ChatgptExecutor().transformRequest("gpt-6.3-astra", {
      input: "hi",
      tools: [{ type: "tool_search" }],
      tool_choice: "required",
    }, true, CREDENTIALS);
    expect(empty.tools).toBeUndefined();
    expect(empty.tool_choice).toBeUndefined();

    const hosted = new ChatgptExecutor().transformRequest("gpt-6.3-astra", {
      input: "hi",
      tools: [{ type: "web_search" }, { type: "image_generation" }],
      tool_choice: { type: "image_generation" },
    }, true, CREDENTIALS);
    expect(hosted.tool_choice).toBeUndefined();

    const auto = new ChatgptExecutor().transformRequest("gpt-6.3-astra", {
      input: "hi",
      tools: [{ type: "web_search" }, { type: "tool_search", name: "search" }],
      tool_choice: "auto",
    }, true, CREDENTIALS);
    expect(auto.tool_choice).toBe("auto");
  });

  it("rejects namespace nesting deeper than the recursion limit", () => {
    let tools = [FN("leaf")];
    for (let i = 0; i < 6; i++) tools = [{ type: "namespace", name: `ns${i}`, tools }];
    expect(() => new ChatgptExecutor().transformRequest("gpt-6.3-astra", { input: "hi", tools }, true, CREDENTIALS))
      .toThrow("Invalid ChatGPT tools.");
  });
});

describe("ChatGPT Plan tool sanitization properties", () => {
  propTest(
    "unsupported tools never reach tools or additional_tools",
    property(gen.array(TOOL, { maxLength: 8 }), (tools) => {
      const out = new ChatgptExecutor().transformRequest("gpt-6.3-astra", { input: "hi", tools }, true, CREDENTIALS);
      for (const tool of out.tools || []) expect(["web_search", "web_search_preview"].includes(tool.type)).toBe(true);
      for (const item of out.input || []) {
        if (item.type !== "additional_tools") continue;
        for (const tool of item.tools) expect(["function", "custom"].includes(tool.type)).toBe(true);
      }
    }),
  );

  propTest(
    "every generated client tool survives flattening in order",
    property(gen.array(TOOL, { maxLength: 8 }), (tools) => {
      const clientNames = [];
      const walk = (items) => {
        for (const tool of items) {
          if (tool.type === "namespace") walk(tool.tools);
          else if (tool.type === "function" || tool.type === "custom") clientNames.push(`${tool.type}:${tool.name}`);
        }
      };
      walk(tools);
      const out = new ChatgptExecutor().transformRequest("gpt-6.3-astra", { input: "hi", tools }, true, CREDENTIALS);
      const additional = out.input.find((item) => item.type === "additional_tools");
      const sent = additional ? additional.tools.map((tool) => `${tool.type}:${tool.name}`) : [];
      expect(sent).toEqual(clientNames);
    }),
  );
});
