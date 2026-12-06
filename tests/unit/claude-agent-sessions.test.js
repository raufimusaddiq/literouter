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
  const state = { queries: [], prompts: [], deletes: [], failQueries: 0, interrupts: 0, closes: 0 };
  const sdk = {
    state,
    query({ prompt, options }) {
      if (state.failQueries > 0) {
        state.failQueries -= 1;
        throw new Error("fork boot failed");
      }
      const queue = [];
      let wake = null;
      let closed = false;
      const iterator = {
        next() {
          if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => { wake = () => resolve(iterator.next()); });
        },
      };
      const session = {
        [Symbol.asyncIterator]() { return iterator; },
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
      state.queries.push({ prompt, options, session });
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
    deleteSession: async (id) => {
      if (process.env.CLAUDE_CONFIG_DIR !== path.join(install.CLAUDE_AGENT_DIR, "profiles", "conn-sess")) {
        throw new Error(`Session ${id} not found in any project directory`);
      }
      state.deletes.push(id);
    },
    createSdkMcpServer: (options) => ({ type: "sdk", name: options.name, tools: options.tools }),
    tool: (name, description, inputSchema, handler, extras) => ({
      name,
      description,
      inputSchema,
      handler,
      extras,
      _meta: extras?.alwaysLoad ? { "anthropic/alwaysLoad": true } : undefined,
    }),
  };
  return sdk;
}

const streamEvent = (event) => ({ type: "stream_event", parent_tool_use_id: null, event });

const myTool = { name: "my_tool", description: "d", input_schema: { type: "object", properties: { a: { type: "number" } } } };
const otherTool = { name: "other_tool", description: "d", input_schema: { type: "object", properties: {} } };

const CONVERSATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FORK_UUID = "11111111-1111-4111-8111-111111111111";

const assistantToolUse = (id, name, uuid) => ({
  type: "assistant",
  uuid,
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

const assistantText = (text, uuid) => ({
  type: "assistant",
  uuid,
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

const textTurn = (id, text, uuid) => [
  assistantText(text, uuid),
  streamEvent({ type: "message_start", message: { id } }),
  streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
  streamEvent({ type: "content_block_stop", index: 0 }),
  streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
  streamEvent({ type: "message_stop" }),
  { type: "result", subtype: "success" },
];

const toolUseTurn = (id) => [
  assistantToolUse(id, "mcp__literouter__my_tool"),
  streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__literouter__my_tool", input: {} } }),
  streamEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }),
  streamEvent({ type: "content_block_stop", index: 0 }),
  streamEvent({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
  streamEvent({ type: "message_stop" }),
];

const BIG_IMAGE = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(8_000_000) } };
const BIG_PDF = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "B".repeat(45_000_000) } };
const SMALL_PDF = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "PDF" } };
const IMAGE_NOTICE = "[image omitted: 5.7 MB exceeds the 5 MB limit]";
const DOCUMENT_NOTICE = "[document omitted: 32.2 MB exceeds the 32 MB limit]";
const ATTACHMENT = "Attached document or image follows.";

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
  const startTurn = async (body, messages, queryCount = 1) => {
    const promise = run(body);
    await viHelper.waitFor(() => expect(sdk.state.queries.length).toBeGreaterThanOrEqual(queryCount));
    const query = sdk.state.queries[sdk.state.queries.length - 1];
    for (const message of messages) query.session.push(message);
    return promise;
  };
  return { sdk, run, startTurn };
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
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }], tools: [myTool] }, toolUseTurn("tu_1"));
    const text1 = await (await turn1).response.text();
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

    const query = sdk.state.queries[0];
    const tool = query.options.mcpServers.literouter.tools[0];
    const hook = query.options.hooks.PreToolUse[0].hooks[0];
    await hook({ hook_event_name: "PreToolUse", tool_use_id: "tu_1", tool_name: "my_tool" });
    const handlerPromise = tool.handler();

    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "done" }] },
      ],
      tools: [myTool],
    }, textTurn("msg_2", "hi"));
    const text2 = await (await turn2).response.text();
    expect(text2).toContain("\"text\":\"hi\"");
    expect(sdk.state.queries).toHaveLength(1);
    expect(sdk.state.closes).toBe(0);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(1));
    expect(await handlerPromise).toEqual({ content: [{ type: "text", text: "done" }], isError: false });
  });

  it("falls back to a checkpoint restart when the history does not match", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }] }, textTurn("msg_1", "hi"));
    await (await turn1).response.text();

    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "yo" },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: "again" },
      ],
    }, textTurn("msg_2", "hi"), 2);
    const text2 = await (await turn2).response.text();
    expect(text2).toContain("\"text\":\"hi\"");
    expect(sdk.state.closes).toBe(1);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(2));
    const checkpoint = sdk.state.prompts[1].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: yo");
    expect(checkpoint.text).toContain("assistant: hi");
  });

  it("forks the session at the last matching turn when the history is edited", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }] }, textTurn("msg_1", "one", FORK_UUID));
    await (await turn1).response.text();
    const firstId = sdk.state.queries[0].options.sessionId;

    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more" },
      ],
    }, textTurn("msg_2", "two"));
    await (await turn2).response.text();
    expect(sdk.state.queries).toHaveLength(1);

    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "edited" },
      ],
    }, textTurn("msg_3", "three"), 2);
    const text3 = await (await turn3).response.text();
    expect(text3).toContain("\"text\":\"three\"");
    const forked = sdk.state.queries[1];
    expect(forked.options.resume).toBe(firstId);
    expect(forked.options.forkSession).toBe(true);
    expect(forked.options.resumeSessionAt).toBe(FORK_UUID);
    expect(sdk.state.closes).toBe(1);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(3));
    expect(sdk.state.prompts[2].message.content).toEqual([{ type: "text", text: "edited" }]);

    await executorModule.__test__.stopAllSessions();
    expect(sdk.state.deletes).toEqual([firstId, forked.options.sessionId]);
    expect(process.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it("forks when the client undoes turns and asks again", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }] }, textTurn("msg_1", "one", FORK_UUID));
    await (await turn1).response.text();
    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more" },
      ],
    }, textTurn("msg_2", "two"));
    await (await turn2).response.text();

    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "third" },
      ],
    }, textTurn("msg_3", "three"), 2);
    await (await turn3).response.text();
    expect(sdk.state.queries[1].options.resumeSessionAt).toBe(FORK_UUID);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(3));
    expect(sdk.state.prompts[2].message.content).toEqual([{ type: "text", text: "third" }]);
  });

  it("falls back to a checkpoint restart when the fork fails", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }] }, textTurn("msg_1", "one", FORK_UUID));
    await (await turn1).response.text();
    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more" },
      ],
    }, textTurn("msg_2", "two"));
    await (await turn2).response.text();

    sdk.state.failQueries = 1;
    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more-edited" },
        { role: "user", content: "again" },
      ],
    }, textTurn("msg_3", "three"), 2);
    const text3 = await (await turn3).response.text();
    expect(text3).toContain("\"text\":\"three\"");
    expect(sdk.state.queries).toHaveLength(2);
    expect(sdk.state.closes).toBe(1);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(3));
    const checkpoint = sdk.state.prompts[2].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: hey");
    expect(checkpoint.text).toContain("assistant: one");
    expect(checkpoint.text).toContain("user: more-edited");
  });

  it("restarts from a checkpoint when an edit lands inside the packed starting history", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more" },
      ],
    }, textTurn("msg_1", "one"));
    await (await turn1).response.text();
    expect(sdk.state.queries).toHaveLength(1);

    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more-edited" },
      ],
    }, textTurn("msg_2", "two"), 2);
    const text2 = await (await turn2).response.text();
    expect(text2).toContain("\"text\":\"two\"");
    expect(sdk.state.queries[1].options.resume).toBeUndefined();
    expect(sdk.state.closes).toBe(1);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(2));
    const checkpoint = sdk.state.prompts[1].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: hey");
    expect(checkpoint.text).toContain("assistant: one");
    expect(sdk.state.prompts[1].message.content.some((block) => block.type === "text" && block.text === "more-edited")).toBe(true);
  });

  it("falls back to a checkpoint when the fork point is a text-plus-tool_result turn", async () => {
    const { sdk, run, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }], tools: [myTool] }, toolUseTurn("tu_1"));
    await (await turn1).response.text();
    const query1 = sdk.state.queries[0];
    await query1.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_use_id: "tu_1", tool_name: "my_tool" });
    const held = query1.options.mcpServers.literouter.tools[0].handler();

    const turn2 = run({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "text", text: "ok" }, { type: "tool_result", tool_use_id: "tu_1", content: "done" }] },
      ],
      tools: [myTool],
    });
    const heldResult = await held;
    for (const message of textTurn("msg_2", "two", "a2-uuid")) query1.session.push(message);
    const text2 = await (await turn2).response.text();
    expect(text2).toContain("\"text\":\"two\"");
    expect(heldResult).toEqual({ content: [{ type: "text", text: "done" }], isError: false });

    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "text", text: "ok" }, { type: "tool_result", tool_use_id: "tu_1", content: "done" }] },
        { role: "assistant", content: [{ type: "text", text: "two-edited" }] },
      ],
      tools: [myTool],
    }, textTurn("msg_3", "three"), 2);
    const text3 = await (await turn3).response.text();
    expect(text3).toContain("\"text\":\"three\"");
    expect(sdk.state.queries[1].options.resume).toBeUndefined();
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(3));
    const checkpoint = sdk.state.prompts[2].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: hey");
  });

  it("falls back to a checkpoint restart when the forked session fails during boot", async () => {
    const { sdk, run, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }] }, textTurn("msg_1", "one", FORK_UUID));
    await (await turn1).response.text();
    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more" },
      ],
    }, textTurn("msg_2", "two"));
    await (await turn2).response.text();

    const turn3 = run({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "edited" },
      ],
    });
    await viHelper.waitFor(() => expect(sdk.state.queries.length).toBe(2));
    sdk.state.queries[1].session.push({ type: "result", subtype: "error_during_execution", errors: ["resume rejected"] });
    sdk.state.queries[1].session.end();
    await viHelper.waitFor(() => expect(sdk.state.queries.length).toBe(3));
    for (const message of textTurn("msg_3", "three")) sdk.state.queries[2].session.push(message);
    const text3 = await (await turn3).response.text();
    expect(text3).toContain("\"text\":\"three\"");
    expect(sdk.state.queries[1].options.resumeSessionAt).toBe(FORK_UUID);
    expect(sdk.state.queries[2].options.resume).toBeUndefined();
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(4));
    const checkpoint = sdk.state.prompts[3].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: hey");
    expect(checkpoint.text).toContain("assistant: one");
    expect(sdk.state.prompts[3].message.content.some((block) => block.type === "text" && block.text === "edited")).toBe(true);
  });

  it("falls back to a checkpoint restart when a second edit lands inside the forked prefix", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }] }, textTurn("msg_1", "one", FORK_UUID));
    await (await turn1).response.text();
    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more" },
      ],
    }, textTurn("msg_2", "two"));
    await (await turn2).response.text();

    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more-edited" },
      ],
    }, textTurn("msg_3", "three"), 2);
    await (await turn3).response.text();
    expect(sdk.state.queries[1].options.resumeSessionAt).toBe(FORK_UUID);

    const turn4 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more-edited-again" },
      ],
    }, textTurn("msg_4", "four"), 3);
    const text4 = await (await turn4).response.text();
    expect(text4).toContain("\"text\":\"four\"");
    expect(sdk.state.queries[2].options.resume).toBeUndefined();
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(4));
    const checkpoint = sdk.state.prompts[3].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: hey");
    expect(checkpoint.text).toContain("assistant: one");
  });

  it("falls back to a checkpoint when a multi-message delta is edited at its last message", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }] }, textTurn("msg_1", "one", FORK_UUID));
    await (await turn1).response.text();

    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "alpha" },
        { role: "user", content: "beta" },
      ],
    }, textTurn("msg_2", "two"));
    await (await turn2).response.text();

    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "alpha" },
        { role: "user", content: "beta-edited" },
      ],
    }, textTurn("msg_3", "three"), 2);
    const text3 = await (await turn3).response.text();
    expect(text3).toContain("\"text\":\"three\"");
    expect(sdk.state.queries[1].options.resume).toBeUndefined();
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(3));
    const checkpoint = sdk.state.prompts[2].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: hey");
    expect(checkpoint.text).toContain("assistant: one");
    expect(checkpoint.text).toContain("user: alpha");
    expect(checkpoint.text).not.toContain("user: beta");
  });

  it("falls back to a checkpoint when the fork point is a tool_result-only turn", async () => {
    const { sdk, run, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }], tools: [myTool] }, toolUseTurn("tu_1"));
    await (await turn1).response.text();
    const query1 = sdk.state.queries[0];
    await query1.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_use_id: "tu_1", tool_name: "my_tool" });
    const held = query1.options.mcpServers.literouter.tools[0].handler();

    const turn2 = run({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "done" }] },
      ],
      tools: [myTool],
    });
    const heldResult = await held;
    for (const message of textTurn("msg_2", "two", "a2-uuid")) query1.session.push(message);
    const text2 = await (await turn2).response.text();
    expect(text2).toContain("\"text\":\"two\"");
    expect(heldResult).toEqual({ content: [{ type: "text", text: "done" }], isError: false });

    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "done" }] },
        { role: "assistant", content: [{ type: "text", text: "two-edited" }] },
      ],
      tools: [myTool],
    }, textTurn("msg_3", "three"), 2);
    const text3 = await (await turn3).response.text();
    expect(text3).toContain("\"text\":\"three\"");
    expect(sdk.state.queries[1].options.resume).toBeUndefined();
  });

  it("forks at a named single-text turn when the edit replaces what follows it", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }] }, textTurn("msg_1", "one", "a1-uuid"));
    await (await turn1).response.text();
    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "alpha" },
      ],
    }, textTurn("msg_2", "two", "a2-uuid"));
    await (await turn2).response.text();

    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "alpha" },
        { role: "user", content: "beta" },
      ],
    }, textTurn("msg_3", "three", "a3-uuid"), 2);
    const text3 = await (await turn3).response.text();
    expect(text3).toContain("\"text\":\"three\"");
    const forked = sdk.state.queries[1];
    expect(forked.options.resume).toBe(sdk.state.queries[0].options.sessionId);
    expect(forked.options.resumeSessionAt).toBe(sdk.state.prompts[1].uuid);
  });

  it("removes the run cwd and syncs credentials when the SDK has no deleteSession", async () => {
    const sdk = controllableSdk();
    delete sdk.deleteSession;
    sdkState.sdk = sdk;
    const executor = new executorModule.ClaudeAgentExecutor();
    const turn = executor.execute({
      model: "claude-sonnet-5",
      body: {
        messages: [{ role: "user", content: "hey" }],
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
      signal: new AbortController().signal,
    });
    await viHelper.waitFor(() => expect(sdk.state.queries.length).toBe(1));
    for (const message of textTurn("msg_1", "hi")) sdk.state.queries[0].session.push(message);
    const text = await (await turn).response.text();
    expect(text).toContain("\"text\":\"hi\"");
    const runsDir = path.join(install.CLAUDE_AGENT_DIR, "runs");
    expect(fs.readdirSync(runsDir)).toHaveLength(1);
    const marker = path.join(profileModule.profileDir("conn-sess"), ".literouter-sync.json");
    fs.rmSync(marker, { force: true });
    await executorModule.__test__.stopAllSessions();
    expect(fs.readdirSync(runsDir)).toHaveLength(0);
    await viHelper.waitFor(() => expect(fs.existsSync(marker)).toBe(true));
  });

  it("stops an idle session after five minutes", async () => {
    const { sdk, run } = setup();
    viHelper.useFakeTimers();
    const turnPromise = run({ messages: [{ role: "user", content: "hey" }] });
    for (let i = 0; i < 100 && sdk.state.queries.length === 0; i++) {
      await viHelper.advanceTimersByTimeAsync(1);
    }
    expect(sdk.state.queries).toHaveLength(1);
    const query = sdk.state.queries[0];
    for (const message of textTurn("msg_1", "hi")) query.session.push(message);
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
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }], tools: [myTool] }, textTurn("msg_1", "hi"));
    await (await turn1).response.text();

    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: "more" },
      ],
      tools: [otherTool],
    }, textTurn("msg_2", "hi"), 2);
    await (await turn2).response.text();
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

  it("keeps one process across a three-turn text conversation", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }] }, textTurn("msg_1", "one"));
    await (await turn1).response.text();
    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more" },
      ],
    }, textTurn("msg_2", "two"));
    await (await turn2).response.text();
    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "one" }] },
        { role: "user", content: "more" },
        { role: "assistant", content: [{ type: "text", text: "two" }] },
        { role: "user", content: "again" },
      ],
    }, textTurn("msg_3", "three"));
    const text3 = await (await turn3).response.text();
    expect(text3).toContain("\"text\":\"three\"");
    expect(sdk.state.queries).toHaveLength(1);
    expect(sdk.state.closes).toBe(0);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(3));
    const checkpointed = sdk.state.prompts.some((prompt) => prompt.message.content.some((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>")));
    expect(checkpointed).toBe(false);
  });

  it("keeps one process across a three-turn tool loop", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }], tools: [myTool] }, toolUseTurn("tu_1"));
    await (await turn1).response.text();
    const query = sdk.state.queries[0];
    const tool = query.options.mcpServers.literouter.tools[0];
    const hook = query.options.hooks.PreToolUse[0].hooks[0];
    const fire = async (id) => {
      await hook({ hook_event_name: "PreToolUse", tool_use_id: id, tool_name: "my_tool" });
      return tool.handler();
    };
    const held1 = fire("tu_1");

    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "done1" }] },
      ],
      tools: [myTool],
    }, toolUseTurn("tu_2"));
    await (await turn2).response.text();
    const held2 = fire("tu_2");

    const turn3 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "done1" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_2", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_2", content: [{ type: "text", text: "done2" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }] }] },
      ],
      tools: [myTool],
    }, textTurn("msg_3", "final"));
    const text3 = await (await turn3).response.text();
    expect(text3).toContain("\"text\":\"final\"");
    expect(sdk.state.queries).toHaveLength(1);
    expect(sdk.state.closes).toBe(0);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(1));
    expect(await held1).toEqual({ content: [{ type: "text", text: "done1" }], isError: false });
    expect(await held2).toEqual({
      content: [{ type: "text", text: "done2" }, { type: "image", data: "AAA", mimeType: "image/png" }],
      isError: false,
    });
  });

  it("delivers image and document tool results through the MCP result and the PostToolUse hook", async () => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }], tools: [myTool] }, toolUseTurn("tu_1"));
    await (await turn1).response.text();
    const query = sdk.state.queries[0];
    const tool = query.options.mcpServers.literouter.tools[0];
    await query.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_use_id: "tu_1", tool_name: "my_tool" });
    const handlerPromise = tool.handler();

    const document = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "PDF" } };
    const urlImage = { type: "image", source: { type: "url", url: "https://x.test/y.png" } };
    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", is_error: true, content: [
          { type: "text", text: "see" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
          urlImage,
          document,
        ] }] },
      ],
      tools: [myTool],
    }, textTurn("msg_2", "hi"));
    await (await turn2).response.text();
    expect(await handlerPromise).toEqual({
      content: [
        { type: "text", text: "see" },
        { type: "image", data: "AAA", mimeType: "image/png" },
        { type: "text", text: "Attached document or image follows." },
      ],
      isError: true,
    });
    const hookOut = await query.options.hooks.PostToolUse[0].hooks[0]({ hook_event_name: "PostToolUse", tool_use_id: "tu_1" });
    expect(hookOut.hookSpecificOutput.updatedMCPToolOutput).toEqual([
      { type: "text", text: "see" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
      urlImage,
      document,
      { type: "text", text: "Attached document or image follows." },
    ]);
    expect(await query.options.hooks.PostToolUse[0].hooks[0]({ hook_event_name: "PostToolUse", tool_use_id: "tu_1" })).toEqual({});
  });

  it.each([
    {
      title: "oversized image and document results become size notices",
      result: [BIG_IMAGE, BIG_PDF],
      mcp: [
        { type: "text", text: IMAGE_NOTICE },
        { type: "text", text: DOCUMENT_NOTICE },
      ],
      replacement: undefined,
    },
    {
      title: "an oversized binary mixed with a document keeps every block and notice in the replacement",
      result: [BIG_IMAGE, SMALL_PDF],
      mcp: [
        { type: "text", text: IMAGE_NOTICE },
        { type: "text", text: ATTACHMENT },
      ],
      replacement: [
        { type: "text", text: IMAGE_NOTICE },
        SMALL_PDF,
        { type: "text", text: ATTACHMENT },
      ],
    },
  ])("$title", async (_case) => {
    const { sdk, startTurn } = setup();
    const turn1 = await startTurn({ messages: [{ role: "user", content: "hey" }], tools: [myTool] }, toolUseTurn("tu_1"));
    await (await turn1).response.text();
    const query = sdk.state.queries[0];
    const tool = query.options.mcpServers.literouter.tools[0];
    await query.options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_use_id: "tu_1", tool_name: "my_tool" });
    const handlerPromise = tool.handler();

    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "my_tool", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: _case.result }] },
      ],
      tools: [myTool],
    }, textTurn("msg_2", "hi"));
    await (await turn2).response.text();
    expect(await handlerPromise).toEqual({ content: _case.mcp, isError: false });
    const hookOut = await query.options.hooks.PostToolUse[0].hooks[0]({ hook_event_name: "PostToolUse", tool_use_id: "tu_1" });
    expect(hookOut).toEqual(
      _case.replacement
        ? { hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: _case.replacement } }
        : {},
    );
  });

  it("queues a concurrent request on the same conversation instead of interleaving", async () => {
    const { sdk, run } = setup();
    const aPromise = run({ messages: [{ role: "user", content: "hey" }] });
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(1));
    const query = sdk.state.queries[0];
    const bPromise = run({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "aaa" }] },
        { role: "user", content: "more" },
      ],
    });
    for (const message of textTurn("msg_a", "aaa")) query.session.push(message);
    const a = await aPromise;
    const textA = await a.response.text();
    for (const message of textTurn("msg_b", "bbb")) query.session.push(message);
    const b = await bPromise;
    const textB = await b.response.text();
    expect(textA).toContain("\"text\":\"aaa\"");
    expect(textB).toContain("\"text\":\"bbb\"");
    expect(sdk.state.queries).toHaveLength(1);
    expect(sdk.state.closes).toBe(0);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(2));
  });

  it("drops a crashed process and falls back to a checkpoint restart", async () => {
    const { sdk, run, startTurn } = setup();
    const turnPromise = run({ messages: [{ role: "user", content: "hey" }] });
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(1));
    const query = sdk.state.queries[0];
    query.session.push(streamEvent({ type: "message_start", message: { id: "msg_1" } }));
    query.session.push(streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } }));
    const turn = await turnPromise;
    query.session.end();
    const text = await turn.response.text();
    expect(text).toContain("par");
    expect(profileModule.isClaudeProfileBusy("conn-sess")).toBe(false);
    expect(executorModule.__test__.runningCounts().total).toBe(0);

    const turn2 = await startTurn({
      messages: [
        { role: "user", content: "hey" },
        { role: "assistant", content: [{ type: "text", text: "par" }] },
        { role: "user", content: "again" },
      ],
    }, textTurn("msg_2", "hi"), 2);
    await (await turn2).response.text();
    expect(sdk.state.closes).toBe(0);
    await viHelper.waitFor(() => expect(sdk.state.prompts).toHaveLength(2));
    const checkpoint = sdk.state.prompts[1].message.content.find((block) => block.type === "text" && block.text.startsWith("<conversation-checkpoint>"));
    expect(checkpoint.text).toContain("user: hey");
  });

  it("streams chunks to the client before the turn ends", async () => {
    const { sdk, run } = setup();
    const turnPromise = run({ messages: [{ role: "user", content: "hey" }] });
    await viHelper.waitFor(() => expect(sdk.state.queries).toHaveLength(1));
    const query = sdk.state.queries[0];
    query.session.push(streamEvent({ type: "message_start", message: { id: "msg_1" } }));
    const turn = await turnPromise;
    const reader = turn.response.body.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain("event: message_start");
    query.session.push(streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "late" } }));
    const second = await reader.read();
    expect(decoder.decode(second.value)).toContain("late");
    query.session.push({ type: "result", subtype: "success" });
    const done = await reader.read();
    expect(done.done).toBe(true);
    expect(sdk.state.closes).toBe(0);
  });

  it("passes the setup token on the persistent path and restarts the session when the token changes", async () => {
    const sdk = controllableSdk();
    sdkState.sdk = sdk;
    const executor = new executorModule.ClaudeAgentExecutor();
    const runWith = (accessToken, messages) => executor.execute({
      model: "claude-sonnet-5",
      body: { messages, metadata: { user_id: `user_abc_session_${CONVERSATION}` } },
      stream: true,
      credentials: {
        connectionId: "conn-setup-sess",
        authType: "oauth",
        accessToken,
        providerSpecificData: { claudeLoginMethod: "setup-token" },
        rawHeaders: {},
      },
      signal: new AbortController().signal,
    });

    const turn1 = runWith("sk-ant-oat01-a", [{ role: "user", content: "hey" }]);
    await viHelper.waitFor(() => expect(sdk.state.queries.length).toBeGreaterThanOrEqual(1));
    expect(sdk.state.queries[0].options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-a");
    for (const message of textTurn("msg_1", "hi")) sdk.state.queries[0].session.push(message);
    await (await turn1).response.text();

    const turn2 = runWith("sk-ant-oat01-b", [
      { role: "user", content: "hey" },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
      { role: "user", content: "again" },
    ]);
    await viHelper.waitFor(() => expect(sdk.state.queries.length).toBeGreaterThanOrEqual(2));
    expect(sdk.state.queries[1].options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-b");
    for (const message of textTurn("msg_2", "hi")) sdk.state.queries[1].session.push(message);
    const text2 = await (await turn2).response.text();
    expect(text2).toContain("\"text\":\"hi\"");
    expect(sdk.state.closes).toBe(1);
  });

  it("keeps a normal connection's session across token rotations", async () => {
    const sdk = controllableSdk();
    sdkState.sdk = sdk;
    const executor = new executorModule.ClaudeAgentExecutor();
    const runWith = (accessToken, messages = [{ role: "user", content: "hey" }]) => executor.execute({
      model: "claude-sonnet-5",
      body: { messages, metadata: { user_id: `user_abc_session_${CONVERSATION}` } },
      stream: true,
      credentials: {
        connectionId: "conn-rotate",
        authType: "oauth",
        accessToken,
        refreshToken: "r1",
        rawHeaders: {},
      },
      signal: new AbortController().signal,
    });

    const turn1 = runWith("a1");
    await viHelper.waitFor(() => expect(sdk.state.queries.length).toBeGreaterThanOrEqual(1));
    expect(sdk.state.queries[0].options.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    for (const message of textTurn("msg_1", "hi")) sdk.state.queries[0].session.push(message);
    await (await turn1).response.text();

    const turn2 = runWith("a2", [
      { role: "user", content: "hey" },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
      { role: "user", content: "again" },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const message of textTurn("msg_2", "hi")) sdk.state.queries[0].session.push(message);
    const text2 = await (await turn2).response.text();
    expect(text2).toContain("\"text\":\"hi\"");
    expect(sdk.state.queries).toHaveLength(1);
    expect(sdk.state.closes).toBe(0);
  });

  it("records live rate-limit windows from the conversation session", async () => {
    const live = await import("../../open-sse/services/usage/claudeLive.js");
    live.__resetClaudeLiveForTests();
    const { startTurn } = setup();
    const turn = await startTurn({ messages: [{ role: "user", content: "hey" }] }, [
      { type: "rate_limit_event", rate_limit_info: { rateLimitType: "seven_day_sonnet", utilization: 0.25, status: "allowed" } },
      ...textTurn("msg_live", "hi"),
    ]);
    const text = await (await turn).response.text();
    expect(text).toContain("\"text\":\"hi\"");
    const merged = live.applyClaudeLiveUsage({ fetchedAt: 0 }, "conn-sess");
    expect(merged.quotas["weekly sonnet (7d)"]).toMatchObject({ used: 25, source: "live", status: "allowed" });
  });
});