import { beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { vi } from "#test/vi";
import { useTempDataDirAtLoad } from "#test/tempDataDir";

useTempDataDirAtLoad("claude-agent-exec-");

const fetchCalls = [];
globalThis.fetch = vi.fn(async (url) => {
  fetchCalls.push(String(url));
  return new Response("event: message_start\ndata: {\"type\":\"message_start\"}\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
});

const sdkState = vi.hoisted(() => ({ sdk: null }));
vi.mock("@/lib/claudeAgent/loader.js", () => ({
  loadClaudeAgentSdk: async () => sdkState.sdk,
}));

let install;
let executorModule;
let sharedModule;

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

function fakeSdk(messages, { hangAtEnd = false } = {}) {
  const state = { queries: [], mcpServers: [], interrupts: 0, closes: 0 };
  const sdk = {
    state,
    query(params) {
      state.queries.push(params);
      let index = 0;
      return {
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              if (index < messages.length) return { value: messages[index++], done: false };
              if (hangAtEnd) return new Promise(() => {});
              return { value: undefined, done: true };
            },
          };
        },
        interrupt: async () => { state.interrupts += 1; },
        close: () => { state.closes += 1; },
      };
    },
    createSdkMcpServer(options) {
      state.mcpServers.push(options);
      return { type: "sdk", name: options.name, tools: options.tools };
    },
    tool(name, description, inputSchema, handler, extras) {
      return {
        name,
        description,
        inputSchema,
        handler,
        extras,
        _meta: extras?.alwaysLoad ? { "anthropic/alwaysLoad": true } : undefined,
      };
    },
  };
  return sdk;
}

const streamEvent = (event) => ({ type: "stream_event", parent_tool_use_id: null, event });

const oauthCredentials = () => ({
  connectionId: "conn-1",
  authType: "oauth",
  accessToken: "sk-ant-oat01-test",
  refreshToken: "r1",
});

const requestSignal = new AbortController().signal;

const myTool = { name: "my_tool", description: "d", input_schema: { type: "object", properties: { a: { type: "number" } } } };

async function runAgent(messages, body = {}, { stream = true, hangAtEnd = false, proxyOptions, log, credentials } = {}) {
  sdkState.sdk = fakeSdk(messages, { hangAtEnd });
  const executor = new executorModule.ClaudeAgentExecutor();
  return executor.execute({
    model: "claude-sonnet-5",
    body: { messages: [{ role: "user", content: "hey" }], ...body },
    stream,
    credentials: credentials || oauthCredentials(),
    signal: requestSignal,
    log,
    proxyOptions,
  });
}

const textStream = (id) => [
  streamEvent({ type: "message_start", message: { id } }),
  streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }),
  streamEvent({ type: "content_block_stop", index: 0 }),
  streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
  streamEvent({ type: "message_stop" }),
  { type: "result", subtype: "success" },
];

beforeAll(async () => {
  install = await import("@/lib/claudeAgent/install.js");
  seedInstall();
  const db = await import("@/lib/db/index.js");
  await db.initDb();
  executorModule = await import("../../open-sse/executors/claude-agent.js");
  sharedModule = await import("../../open-sse/executors/claudeAgent/shared.js");
});

describe("claude agent executor", () => {
  it("streams SDK stream events as Claude SSE", async () => {
    const result = await runAgent(textStream("msg_1"));
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get("content-type")).toBe("text/event-stream");
    const text = await result.response.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("\"text\":\"hi\"");
    expect(text).toContain("event: message_stop");
    const state = sdkState.sdk.state;
    expect(state.interrupts).toBe(1);
    expect(state.closes).toBe(1);
  });

  it("reuses one working directory per connection so the prompt prefix stays cacheable", async () => {
    await (await runAgent(textStream("msg_cwd_1"))).response.text();
    const first = sdkState.sdk.state.queries[0].options.cwd;
    await (await runAgent(textStream("msg_cwd_2"))).response.text();
    const second = sdkState.sdk.state.queries[0].options.cwd;
    expect(second).toBe(first);
    expect(path.basename(second)).toBe("conn-1");
    expect(fs.existsSync(second)).toBe(true);

    await (await runAgent(textStream("msg_cwd_3"), {}, { credentials: { ...oauthCredentials(), connectionId: "conn-2" } })).response.text();
    const third = sdkState.sdk.state.queries[0].options.cwd;
    expect(third).not.toBe(first);
  });

  it("keeps the checkpoint blocks of one turn byte-identical in the next turn", () => {
    const turnOne = sharedModule.buildPromptContent({ messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: [{ type: "text", text: "b" }] },
      { role: "user", content: "c" },
    ] });
    const turnTwo = sharedModule.buildPromptContent({ messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: [{ type: "text", text: "b" }] },
      { role: "user", content: "c" },
      { role: "assistant", content: [{ type: "text", text: "d" }] },
      { role: "user", content: "e" },
    ] });
    const texts = (content) => content.filter((block) => block.type === "text").map((block) => block.text);
    const first = texts(turnOne);
    expect(texts(turnTwo).slice(0, first.length - 1)).toEqual(first.slice(0, -1));
    expect(first[0].startsWith("<conversation-checkpoint>")).toBe(true);
    expect(turnOne[turnOne.length - 2].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(turnTwo[turnTwo.length - 2].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("captures tool_use with the original name and stops the session", async () => {
    const result = await runAgent([
      streamEvent({ type: "message_start", message: { id: "msg_2" } }),
      streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "mcp__literouter__my_tool", input: {} } }),
      streamEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"a\":1}" } }),
      streamEvent({ type: "content_block_stop", index: 0 }),
      streamEvent({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      streamEvent({ type: "message_stop" }),
      { type: "result", subtype: "success" },
    ], { tools: [myTool] });
    const text = await result.response.text();
    expect(text).toContain("\"name\":\"my_tool\"");
    expect(text).not.toContain("mcp__literouter__my_tool");
    expect(text).toContain("\"stop_reason\":\"tool_use\"");
    const state = sdkState.sdk.state;
    expect(state.interrupts).toBe(1);
    expect(state.closes).toBe(1);
    expect(state.mcpServers).toHaveLength(1);
    expect(state.mcpServers[0].name).toBe("literouter");
    expect(state.mcpServers[0].tools[0].name).toBe("my_tool");
    expect(state.mcpServers[0].tools[0].extras.annotations.readOnlyHint).toBe(false);
    expect(state.mcpServers[0].tools[0].extras.alwaysLoad).toBe(true);
    expect(state.mcpServers[0].tools[0]._meta["anthropic/alwaysLoad"]).toBe(true);
    expect(state.mcpServers[0].tools[0]._meta["anthropic/maxResultSizeChars"]).toBe(500_000);
  });

  it("closes the stream at message_stop after a tool_use even when the session never ends", async () => {
    const result = await runAgent([
      streamEvent({ type: "message_start", message: { id: "msg_t" } }),
      streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_t", name: "mcp__literouter__my_tool", input: {} } }),
      streamEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"a\":1}" } }),
      streamEvent({ type: "content_block_stop", index: 0 }),
      streamEvent({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      streamEvent({ type: "message_stop" }),
    ], { tools: [myTool] }, { hangAtEnd: true });
    const text = await result.response.text();
    expect(text).toContain("event: message_stop");
    expect(text).toContain("\"stop_reason\":\"tool_use\"");
    expect(text).toContain("\"name\":\"my_tool\"");
    expect(text).not.toContain("mcp__literouter__my_tool");
    expect(sdkState.sdk.state.interrupts).toBe(1);
    expect(sdkState.sdk.state.closes).toBe(1);
    expect(executorModule.__test__.runningCounts().total).toBe(0);
    const { isClaudeProfileBusy } = await import("@/lib/claudeAgent/profile.js");
    expect(isClaudeProfileBusy("conn-1")).toBe(false);
  });

  it("renders prior turns as a conversation checkpoint", async () => {
    const result = await runAgent([
      streamEvent({ type: "message_start", message: { id: "msg_3" } }),
      streamEvent({ type: "message_stop" }),
      { type: "result", subtype: "success" },
    ], {
      messages: [
        { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }, { type: "text", text: "see attached" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_9", name: "my_tool", input: { a: 1 } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_9", content: "done", is_error: true }] },
        { role: "user", content: "latest" },
      ],
    });
    await result.response.text();
    const params = sdkState.sdk.state.queries[0];
    const promptMessages = [];
    for await (const message of params.prompt) promptMessages.push(message);
    expect(promptMessages).toHaveLength(1);
    expect(promptMessages[0].message.role).toBe("user");
    const content = promptMessages[0].message.content;
    const checkpointBlocks = content.filter((block) => block.type === "text" && (block.text.startsWith("<conversation-checkpoint>") || block.text.startsWith("user: ") || block.text.startsWith("assistant: ")));
    const checkpoint = checkpointBlocks.map((block) => block.text).join("\n");
    expect(checkpoint).toContain("user: see attached");
    expect(checkpoint).toContain("<tool_call id=\"tu_9\" name=\"my_tool\">{\"a\":1}</tool_call>");
    expect(checkpoint).toContain("<tool_result id=\"tu_9\" is_error=\"true\">done</tool_result>");
    expect(checkpointBlocks[checkpointBlocks.length - 1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(content.some((block) => block.type === "image")).toBe(true);
    expect(content.some((block) => block.type === "text" && block.text === "latest")).toBe(true);
  });

  it("passes documents from prior tool results through the checkpoint as document blocks", async () => {
    const result = await runAgent([
      streamEvent({ type: "message_start", message: { id: "msg_d" } }),
      streamEvent({ type: "message_stop" }),
      { type: "result", subtype: "success" },
    ], {
      messages: [
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_d", content: [
          { type: "text", text: "doc" },
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: "PDF" } },
        ] }] },
        { role: "user", content: "latest" },
      ],
    });
    await result.response.text();
    const promptMessages = [];
    for await (const message of sdkState.sdk.state.queries[0].prompt) promptMessages.push(message);
    const content = promptMessages[0].message.content;
    expect(content.some((block) => block.type === "document" && block.source.data === "PDF")).toBe(true);
    expect(content.some((block) => block.type === "text" && block.text === "latest")).toBe(true);
  });

  it("replaces oversized checkpoint media with a size notice", async () => {
    const result = await runAgent([
      streamEvent({ type: "message_start", message: { id: "msg_o" } }),
      streamEvent({ type: "message_stop" }),
      { type: "result", subtype: "success" },
    ], {
      messages: [
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_o", content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(8_000_000) } },
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: "B".repeat(45_000_000) } },
        ] }] },
        { role: "user", content: "latest" },
      ],
    });
    await result.response.text();
    const promptMessages = [];
    for await (const message of sdkState.sdk.state.queries[0].prompt) promptMessages.push(message);
    const content = promptMessages[0].message.content;
    expect(content).toContainEqual({ type: "text", text: "[image omitted: 5.7 MB exceeds the 5 MB limit]" });
    expect(content).toContainEqual({ type: "text", text: "[document omitted: 32.2 MB exceeds the 32 MB limit]" });
    expect(content.some((block) => block.type === "image" || block.type === "document")).toBe(false);
  });

  it("isolates the Claude Code environment and options", async () => {
    const result = await runAgent([
      streamEvent({ type: "message_start", message: { id: "msg_4" } }),
      streamEvent({ type: "message_stop" }),
      { type: "result", subtype: "success" },
    ], {
      max_tokens: 512,
      thinking: { type: "enabled", budget_tokens: 1024 },
      output_config: { effort: "high" },
      system: [
        { type: "text", text: "x-anthropic-billing-header: cc_version=1.0;" },
        { type: "text", text: "be nice" },
      ],
      tools: [myTool],
    });
    await result.response.text();
    const options = sdkState.sdk.state.queries[0].options;
    expect(options.pathToClaudeCodeExecutable).toBe(install.getInstallInfo().claudePath);
    expect(options.env.CLAUDE_CONFIG_DIR).toBe(path.join(install.CLAUDE_AGENT_DIR, "profiles", "conn-1"));
    expect(options.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe("1");
    expect(options.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(options.env.DISABLE_AUTO_COMPACT).toBe("1");
    expect(options.env.CLAUDE_CODE_ENABLE_AWAY_SUMMARY).toBe("0");
    expect(options.env.ENABLE_TOOL_SEARCH).toBe("false");
    expect(options.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
    expect(options.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK).toBe("1");
    expect(options.env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK).toBe("1");
    expect(options.env.MAX_MCP_OUTPUT_TOKENS).toBe("200000");
    expect(options.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(options.env.DISABLE_AUTOUPDATER).toBe("1");
    expect(options.env.CLAUDE_CODE_ENTRYPOINT).toBe("literouter");
    expect(options.env.CLAUDE_CODE_SIMPLE).toBeUndefined();
    expect(options.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    expect(options.env.MCP_TOOL_TIMEOUT).toBeUndefined();
    expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(options.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(options.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("512");
    expect(options.settingSources).toEqual([]);
    expect(options.settings).toEqual({ disableAllHooks: true });
    expect(options.strictMcpConfig).toBe(true);
    expect(options.skills).toEqual([]);
    expect(options.tools).toEqual([]);
    expect(options.permissionMode).toBe("dontAsk");
    expect(options.allowedTools).toEqual(["mcp__literouter__*"]);
    expect(options.includePartialMessages).toBe(true);
    expect(options.persistSession).toBe(false);
    expect(options.model).toBe("claude-sonnet-5");
    expect(options.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(options.effort).toBe("high");
    expect(options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "be nice\n\nYour tools are named mcp__literouter__<name>." });
    expect(options.cwd.startsWith(path.join(install.CLAUDE_AGENT_DIR, "runs"))).toBe(true);
    expect(fs.existsSync(options.cwd)).toBe(true);
  });

  it("passes the setup token as CLAUDE_CODE_OAUTH_TOKEN for setup-token connections", async () => {
    const result = await runAgent(textStream("msg_setup"), {}, {
      credentials: {
        connectionId: "conn-setup",
        authType: "oauth",
        accessToken: "sk-ant-oat01-setup",
        providerSpecificData: { claudeLoginMethod: "setup-token" },
      },
    });
    await result.response.text();
    const env = sdkState.sdk.state.queries[0].options.env;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-setup");
    expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(install.CLAUDE_AGENT_DIR, "profiles", "conn-setup"));
  });

  it("maps a rejected plan limit to 429 with a reset", async () => {
    const result = await runAgent([
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.now() + 3_600_000 } },
    ]);
    expect(result.response.status).toBe(429);
    expect(result.response.headers.get("retry-after")).toBeTruthy();
    expect(result.response.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");

    const byResultError = await runAgent([
      { type: "result", subtype: "error_during_execution", is_error: true, errors: ["You've hit your usage limit"] },
    ]);
    expect(byResultError.response.status).toBe(429);
  });

  it("records live rate-limit windows and keeps running on allowed_warning", async () => {
    const live = await import("../../open-sse/services/usage/claudeLive.js");
    live.__resetClaudeLiveForTests();
    const result = await runAgent([
      { type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.5, status: "allowed_warning" } },
      ...textStream("msg_live"),
    ]);
    expect(result.response.status).toBe(200);
    await result.response.text();
    const merged = live.applyClaudeLiveUsage({ fetchedAt: 0 }, "conn-1");
    expect(merged.quotas["session (5h)"]).toMatchObject({ used: 50, source: "live", status: "allowed_warning" });
  });

  it("a rejected rate_limit_event locks the account until its reset while another connection stays available", async () => {
    const auth = await import("../../src/sse/services/auth.js");
    const db = await import("@/lib/db/index.js");
    const { classifyClaudeError } = await import("../../open-sse/utils/claudeCloaking.js");
    const a = await db.createProviderConnection({ provider: "claude", authType: "oauth", accessToken: "t1", name: "e2e-a" });
    const b = await db.createProviderConnection({ provider: "claude", authType: "oauth", accessToken: "t2", name: "e2e-b" });
    const resetsAtSec = Math.floor(Date.now() / 1000) + 3600;
    const result = await runAgent(
      [{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: resetsAtSec } }],
      {},
      { credentials: { connectionId: a.id, authType: "oauth", accessToken: "t1" } },
    );
    expect(result.response.status).toBe(429);
    const claudeError = classifyClaudeError(result.response.status, "Claude Code plan limit reached", result.response.headers);
    expect(claudeError?.requestScoped).toBe(false);
    expect(claudeError?.resetsAtMs).toBeGreaterThan(Date.now());
    const decision = await auth.markAccountUnavailable(a.id, result.response.status, "Claude Code plan limit reached", "claude", "m", claudeError.resetsAtMs);
    expect(decision.shouldFallback).toBe(true);
    const locked = await db.getProviderConnectionById(a.id);
    expect(Math.abs(new Date(locked.modelLock_m).getTime() - claudeError.resetsAtMs)).toBeLessThan(2_000);
    const credentials = await auth.getProviderCredentials("claude", null, "m");
    expect(credentials.connectionId).toBe(b.id);
  });

  it("maps an authentication failure to 401", async () => {
    const result = await runAgent([
      { type: "assistant", parent_tool_use_id: null, error: "authentication_failed" },
    ]);
    expect(result.response.status).toBe(401);
  });

  it("assembles a Claude message JSON when the client did not request streaming", async () => {
    const result = await runAgent([
      { type: "assistant", parent_tool_use_id: null, message: { id: "msg_6", type: "message", role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } } },
      { type: "result", subtype: "success" },
    ], {}, { stream: false });
    expect(result.response.headers.get("content-type")).toBe("application/json");
    const message = await result.response.json();
    expect(message.type).toBe("message");
    expect(message.content[0].text).toBe("hello");
    expect(message.stop_reason).toBe("end_turn");
    expect(message.usage.output_tokens).toBe(2);
  });

  it("stops a non-stream run at a tool_use message", async () => {
    const result = await runAgent([
      { type: "assistant", parent_tool_use_id: null, message: { id: "msg_7", type: "message", role: "assistant", model: "claude-sonnet-5", content: [{ type: "tool_use", id: "tu_2", name: "mcp__literouter__my_tool", input: { a: 1 } }], stop_reason: "tool_use", usage: {} } },
      { type: "result", subtype: "success" },
    ], { tools: [myTool] }, { stream: false });
    const message = await result.response.json();
    expect(message.content[0].name).toBe("my_tool");
    expect(message.stop_reason).toBe("tool_use");
    expect(sdkState.sdk.state.interrupts).toBe(1);
  });

  it("caps concurrent Claude Code runs per connection and releases every slot", async () => {
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const state = { queries: [] };
    sdkState.sdk = {
      state,
      query(params) {
        state.queries.push(params);
        let gated = false;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                if (!gated) {
                  gated = true;
                  await gate;
                  return { value: streamEvent({ type: "message_start", message: { id: "m" } }), done: false };
                }
                return { value: { type: "result", subtype: "success" }, done: false };
              },
            };
          },
          interrupt: async () => {},
          close: () => {},
        };
      },
      createSdkMcpServer: (options) => ({ type: "sdk", name: options.name }),
      tool: (name) => ({ name }),
    };
    const executor = new executorModule.ClaudeAgentExecutor();
    const run = () => executor.execute({
      model: "claude-sonnet-5",
      body: { messages: [{ role: "user", content: "hey" }] },
      stream: true,
      credentials: oauthCredentials(),
      signal: requestSignal,
    });
    const runs = Array.from({ length: 12 }, run);
    for (let i = 0; i < 200 && state.queries.length < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(state.queries).toHaveLength(4);
    releaseGate();
    const results = await Promise.all(runs);
    expect(state.queries).toHaveLength(12);
    for (const result of results) await result.response.text();
    expect(executorModule.__test__.runningCounts()).toEqual({ total: 0, perConnection: {}, queued: 0 });
  });

  it("routes API-key claude connections to the direct executor", async () => {
    fetchCalls.length = 0;
    sdkState.sdk = fakeSdk([]);
    const dispatch = new executorModule.ClaudeDispatchExecutor();
    const result = await dispatch.execute({
      model: "claude-sonnet-5",
      body: { model: "claude-sonnet-5", messages: [{ role: "user", content: "ping" }], stream: true },
      stream: true,
      credentials: { connectionId: "conn-2", authType: "apikey", apiKey: "sk-ant-api01-test" },
      signal: requestSignal,
    });
    expect(result.response.status).toBe(200);
    expect(fetchCalls.length).toBeGreaterThan(0);
    expect(sdkState.sdk.state.queries).toHaveLength(0);
  });

  it("routes OAuth claude connections through the Claude Agent SDK", async () => {
    sdkState.sdk = fakeSdk([
      streamEvent({ type: "message_start", message: { id: "msg_8" } }),
      streamEvent({ type: "message_stop" }),
      { type: "result", subtype: "success" },
    ]);
    const dispatch = new executorModule.ClaudeDispatchExecutor();
    const result = await dispatch.execute({
      model: "claude-sonnet-5",
      body: { messages: [{ role: "user", content: "hey" }] },
      stream: true,
      credentials: oauthCredentials(),
      signal: requestSignal,
    });
    expect(result.response.status).toBe(200);
    expect(sdkState.sdk.state.queries).toHaveLength(1);
    await result.response.text();
  });

  it("passes the connection proxy to the Claude Code child env", async () => {
    const result = await runAgent(textStream("msg_p"), {}, {
      proxyOptions: {
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://user:pass@proxy.internal:8080",
        connectionNoProxy: "localhost",
      },
    });
    await result.response.text();
    const env = sdkState.sdk.state.queries[0].options.env;
    expect(env.HTTPS_PROXY).toBe("http://user:pass@proxy.internal:8080");
    expect(env.HTTP_PROXY).toBe("http://user:pass@proxy.internal:8080");
    expect(env.NO_PROXY).toBe("localhost");
  });

  it("fails closed when strictProxy resolves no proxy", async () => {
    vi.stubEnv("HTTPS_PROXY", undefined);
    vi.stubEnv("ALL_PROXY", undefined);
    try {
      const result = await runAgent(textStream("msg_s"), {}, { proxyOptions: { strictProxy: true, proxyPoolId: "pool-1" } });
      expect(result.response.status).toBe(502);
      expect(sdkState.sdk.state.queries).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses the vercel relay for Claude Code connections", async () => {
    const result = await runAgent(textStream("msg_r"), {}, { proxyOptions: { vercelRelayUrl: "https://relay.example/proxy" } });
    expect(result.response.status).toBe(502);
    expect(await result.response.text()).toContain("vercel relay is not supported");
    expect(sdkState.sdk.state.queries).toHaveLength(0);
  });

  it("leaves the proxy env untouched when nothing resolves", async () => {
    vi.stubEnv("HTTPS_PROXY", undefined);
    vi.stubEnv("HTTP_PROXY", undefined);
    vi.stubEnv("ALL_PROXY", undefined);
    vi.stubEnv("NO_PROXY", undefined);
    try {
      const result = await runAgent(textStream("msg_n"), {});
      await result.response.text();
      const env = sdkState.sdk.state.queries[0].options.env;
      expect(env.HTTPS_PROXY).toBeUndefined();
      expect(env.HTTP_PROXY).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("logs the proxy url masked", async () => {
    const info = vi.fn();
    const log = { info, debug() {}, warn() {}, error() {} };
    const parseable = await runAgent(textStream("msg_m"), {}, {
      proxyOptions: { connectionProxyEnabled: true, connectionProxyUrl: "http://user:pass@proxy.internal:8080" },
      log,
    });
    await parseable.response.text();
    const masked = JSON.stringify(info.mock.calls);
    expect(masked).toContain("proxy.internal:8080");
    expect(masked).not.toContain("user:pass");

    info.mock.calls.length = 0;
    const unparseable = await runAgent(textStream("msg_u"), {}, {
      proxyOptions: { connectionProxyEnabled: true, connectionProxyUrl: "pass@bad host:8080" },
      log,
    });
    await unparseable.response.text();
    const fallback = JSON.stringify(info.mock.calls);
    expect(fallback).toContain("<unparseable proxy url>");
    expect(fallback).not.toContain("pass@");
    expect(fallback).not.toContain("bad host");
  });

  it("serves the OAuth request without the billing header or decoy tools", async () => {
    const result = await runAgent([
      streamEvent({ type: "message_start", message: { id: "msg_9" } }),
      streamEvent({ type: "message_stop" }),
      { type: "result", subtype: "success" },
    ], {
      system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=1.0;" }],
      tools: [myTool],
    });
    await result.response.text();
    const options = sdkState.sdk.state.queries[0].options;
    expect(options.systemPrompt.append).toBe("Your tools are named mcp__literouter__<name>.");
    expect(options.systemPrompt.append).not.toContain("x-anthropic-billing-header");
    const toolNames = sdkState.sdk.state.mcpServers[0].tools.map((tool) => tool.name);
    expect(toolNames).toEqual(["my_tool"]);
  });

  it("no longer cloaks OAuth claude tool names", async () => {
    const { translateRequest } = await import("../../open-sse/translator/index.js");
    const translated = translateRequest(
      "claude", "claude", "claude-sonnet-5",
      { messages: [{ role: "user", content: "hey" }], tools: [{ name: "my_tool", description: "d", input_schema: { type: "object", properties: {} } }] },
      true,
      oauthCredentials(),
      "claude",
    );
    expect(translated.tools.map((tool) => tool.name)).toEqual(["my_tool"]);
    expect(translated._toolNameMap).toBeUndefined();
  });

  it("rejects an aborted request before starting a run", async () => {
    sdkState.sdk = fakeSdk([]);
    const controller = new AbortController();
    controller.abort();
    const executor = new executorModule.ClaudeAgentExecutor();
    await expect(executor.execute({
      model: "claude-sonnet-5",
      body: { messages: [{ role: "user", content: "hey" }] },
      stream: true,
      credentials: oauthCredentials(),
      signal: controller.signal,
    })).rejects.toThrow("Request aborted");
  });
});