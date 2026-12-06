import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { vi as viHelper } from "#test/vi";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-agent-sessions-");

globalThis.fetch = viHelper.fn(async () => new Response("", { headers: { "content-type": "text/event-stream" } }));

const sdkState = viHelper.hoisted(() => ({ sdk: null }));
vi.mock("@/lib/claudeAgent/loader.js", () => ({
  loadClaudeAgentSdk: async () => sdkState.sdk,
}));

let install;
let executorModule;
let profileModule;

function seedInstall() {
  fs.rmSync(path.join(install.CLAUDE_AGENT_DIR, "node_modules"), { recursive: true, force: true });
  fs.mkdirSync(install.packageRoot(), { recursive: true });
  fs.writeFileSync(
    path.join(install.packageRoot(), "package.json"),
    JSON.stringify({ name: install.CLAUDE_AGENT_PACKAGE, version: install.CLAUDE_AGENT_VERSION }),
  );
  const binary = install.findClaudeBinary({ exists: () => true });
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, "");
}

function controllableSdk() {
  const state = { queries: [], prompts: [], interrupts: 0, closes: 0 };
  const sdk = {
    state,
    query({ prompt, options }) {
      state.queries.push({ prompt, options });
      const queue = [];
      let wake = null;
      let closed = false;
      const session = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
              if (closed) return Promise.resolve({ value: undefined, done: true });
              return new Promise((resolve) => { wake = () => resolve(session.next()); });
            },
          };
        },
        push(message) {
          queue.push(message);
          const signal = wake;
          wake = null;
          signal?.();
        },
        end() {
          closed = true;
          const signal = wake;
          wake = null;
          signal?.();
        },
        interrupt: async () => { state.interrupts += 1; },
        close() { state.closes += 1; session.end(); },
      };
      (async () => {
        const reader = prompt.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          state.prompts.push(value);
        }
      })();
      return session;
    },
    createSdkMcpServer: (options) => ({ type: "sdk", name: options.name, tools: options.tools }),
    tool: (name, description, inputSchema, handler, extras) => ({ name, description, inputSchema, handler, extras }),
  };
  return sdk;
}

const streamEvent = (event) => ({ type: "stream_event", parent_tool_use_id: null, event });

const myTool = { name: "my_tool", description: "d", input_schema: { type: "object", properties: { a: { type: "number" } } } };
const otherTool = { name: "other_tool", description: "d", input_schema: { type: "object", properties: {} } };

const CONVERSATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const assistantToolUse = (id, name) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: {
    id: `msg_${id}`,
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5",
    content: [{ type: "tool_use", id, name, input: {} }],
    stop_reason: "tool_use",
    usage: {},
  },
});

const assistantText = (text) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: {
    id: "msg_text",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: {},
  },
});

const textStream = (id) => [
  streamEvent({ type: "message_start", message: { id } }),
  streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }),
  streamEvent({ type: "content_block_stop", index: 0 }),
  streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
  streamEvent({ type: "message_stop" }),
  { type: "result", subtype: "success" },
];

function setup() {
  const sdk = controllableSdk();
  sdkState.sdk = sdk;
  const executor = new executorModule.ClaudeAgentExecutor();
  const run = (body, signal) => executor.execute({
    model: "claude-sonnet-5",
    body: {
      messages: body.messages,
      tools: body.tools,
      metadata: { user_id: `user_abc_session_${CONVERSATION}` },
    },
    stream: true,
    credentials: {
      connectionId: "conn-sess",
      authType: "oauth",
      accessToken: "sk-ant-oat01-test",
      refreshToken: "r1",
      rawHeaders: {},
    },
    signal: signal || new AbortController().signal,
  });
  return { sdk, run };
}

beforeAll(async () => {
  install = await import("@/lib/claudeAgent/install.js");
  seedInstall();
  const db = await import("@/lib/db/index.js");
  await db.initDb();
  executorModule = await import("../../open-sse/executors/claude-agent.js");
  profileModule = await import("@/lib/claudeAgent/profile.js");
});

afterEach(async () => {
  await executorModule.__test__.stopAllSessions();
  viHelper.useRealTimers();
});

describe("claude agent sessions", () => {
  it("reuses one process for a two-turn tool loop and resolves the held call", async () => {
    const { sdk, run } = setup();
    const turn1Promise = run({ messages: [{ role: "user", content: "hey" }], tools: [myTool] });
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(1));
    const query = sdk.state.queries[0];

    query.session.push(assistantToolUse("tu_1", "mcp__literouter__my_tool"));
    query.session.push(streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "mcp__literouter__my_tool", input: {} } }));
    query.session.push(streamEvent({ type: "message_delta", delta: { stop_reason: "tool_use" } }));
    query.session.push(streamEvent({ type: "message_stop" }));
    const turn1 = await turn1Promise;
    const text1 = await turn1.response.text();
    expect(text1).toContain("\"name\":\"my_tool\"");
    expect(text1).toContain("\"stop_reason\":\"tool_use\"");
    expect(text1).not.toContain("mcp__literouter__my_tool");

    expect(sdk.state.closes).toBe(0);
    expect(executorModule.__test__.sessionCount()).toBe(1);
    expect(executorModule.__test__.runningCounts().total).toBe(1);
    expect(profileModule.isClaudeProfileBusy("conn-sess")).toBe(true);

    viHelper.useFakeTimers();
    await viHelper.advanceTimersByTimeAsync(5 * 60_000);
    expect(sdk.state.closes).toBe(0);

    const tool = query.options.mcpServers.literouter.tools[0];
    const hook = query.options.hooks.PreToolUse[0].hooks[0];
    await hook({ hook_event_name: "PreToolUse", tool_use_id: "tu_1", tool_name: "my_tool" });
    const handlerPromise = tool.handler();

    const turn2Promise = run({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "done" }] },
      ],
      tools: [myTool],
    });
    query.session.push(assistantText("ok"));
    for (const message of textStream("msg_2")) query.session.push(message);
    const turn2 = await turn2Promise;
    const text2 = await turn2.response.text();
    expect(text2).toContain("\"text\":\"hi\"");
    expect(sdk.state.queries).toHaveLength(1);
    expect(sdk.state.closes).toBe(0);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(1));
    expect(await handlerPromise).toEqual({ content: [{ type: "text", text: "done" }], isError: false });
  });

  it("falls back to a checkpoint restart when the history does not match", async () => {
    const { sdk, run } = setup();
    const turn1Promise = run({ messages: [{ role: "user", content: "hey" }] });
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(1));
    const query = sdk.state.queries[0];
    for (const message of textStream("msg_1")) query.session.push(message);
    const turn1 = await turn1Promise;
    await turn1.response.text();

    const turn2Promise = run({
      messages: [
        { role: "user", content: "yo" },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: "again" },
      ],
    });
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(2));
    for (const message of textStream("msg_2")) sdk.state.queries[1].session.push(message);
    const turn2 = await turn2Promise;
    const text2 = await turn2.response.text();
    expect(text2).toContain("\"text\":\"hi\"");
    expect(sdk.state.closes).toBe(1);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(2));
    const checkpoint = sdk.state.prompts[1].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: yo");
    expect(checkpoint.text).toContain("assistant: hi");
  });

  it("stops an idle session after five minutes", async () => {
    const { sdk, run } = setup();
    viHelper.useFakeTimers();
    const turnPromise = run({ messages: [{ role: "user", content: "hey" }] });
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(1));
    const query = sdk.state.queries[0];
    for (const message of textStream("msg_1")) query.session.push(message);
    const turn = await turnPromise;
    await turn.response.text();
    expect(sdk.state.closes).toBe(0);
    expect(profileModule.isClaudeProfileBusy("conn-sess")).toBe(true);

    await viHelper.advanceTimersByTimeAsync(5 * 60_000);
    expect(sdk.state.closes).toBe(1);
    expect(profileModule.isClaudeProfileBusy("conn-sess")).toBe(false);
    expect(executorModule.__test__.runningCounts().total).toBe(0);
    expect(executorModule.__test__.sessionCount()).toBe(1);
  });

  it("restarts the process when the tool set changes", async () => {
    const { sdk, run } = setup();
    const turn1Promise = run({ messages: [{ role: "user", content: "hey" }], tools: [myTool] });
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(1));
    for (const message of textStream("msg_1")) sdk.state.queries[0].session.push(message);
    const turn1 = await turn1Promise;
    await turn1.response.text();

    const turn2Promise = run({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: "more" },
      ],
      tools: [otherTool],
    });
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(2));
    for (const message of textStream("msg_2")) sdk.state.queries[1].session.push(message);
    const turn2 = await turn2Promise;
    await turn2.response.text();
    expect(sdk.state.closes).toBe(1);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(2));
    const checkpoint = sdk.state.prompts[1].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: hey");
    const toolNames = sdk.state.queries[1].options.mcpServers.literouter.tools.map((tool) => tool.name);
    expect(toolNames).toEqual(["other_tool"]);
  });

  it("interrupts a mid-stream abort without killing a session that holds no calls", async () => {
    const { sdk, run } = setup();
    const controller = new AbortController();
    const turnPromise = run({ messages: [{ role: "user", content: "hey" }] }, controller.signal);
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(1));
    const query = sdk.state.queries[0];
    query.session.push(streamEvent({ type: "message_start", message: { id: "msg_1" } }));
    const turn = await turnPromise;
    const textPromise = turn.response.text();
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    query.session.push(streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } }));
    query.session.push({ type: "result", subtype: "success" });
    await expect(textPromise).rejects.toThrow("aborted");
    expect(sdk.state.interrupts).toBeGreaterThanOrEqual(1);
    expect(sdk.state.closes).toBe(0);
    expect(executorModule.__test__.sessionCount()).toBe(1);
    expect(executorModule.__test__.runningCounts().total).toBe(1);
  });
});