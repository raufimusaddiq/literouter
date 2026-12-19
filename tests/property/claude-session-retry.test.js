import { afterEach, describe, expect, it } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { runConversation, __test__ } from "../../open-sse/executors/claudeAgent/sessions.js";
import { runningCounts } from "../../open-sse/executors/claudeAgent/runSlots.js";

const user = (content) => ({ role: "user", content });
const assistant = { role: "assistant", content: [{ type: "text", text: "answer" }] };
const event = (type) => ({ type: "stream_event", parent_tool_use_id: null, event: { type } });

function fixture() {
  const children = [];
  const connectionId = "claude-session-test";
  let busy = 0;
  const sdk = {
    query({ prompt, options }) {
      const input = prompt.getReader();
      let output;
      const stream = new ReadableStream({ start(controller) { output = controller; } });
      const child = {
        signal: options.abortController.signal,
        read: async () => (await input.read()).value.message.content,
        send: (message) => output.enqueue(message),
        success() {
          output.enqueue(event("message_start"));
          output.enqueue({ type: "assistant", parent_tool_use_id: null, message: assistant });
          output.enqueue(event("message_stop"));
          output.enqueue({ type: "result", subtype: "success" });
        },
      };
      children.push(child);
      return {
        [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
        interrupt: () => new Promise(() => {}),
        close: () => output.close(),
      };
    },
  };
  const run = (options = {}) => runConversation({
    key: connectionId, connectionId, sdk, credentials: {}, info: {}, profileDir: "/tmp",
    profile: {
      markClaudeProfileBusy: (_, n) => { busy += n; },
      profileDir: () => "/tmp",
      syncProfileCredentials: async () => {},
    },
    body: { messages: [user("hello")] },
    stream: true,
    firstResponseMs: 1000,
    ...options,
  });
  async function child(index) {
    for (let i = 0; i < 50 && children.length <= index; i++) await Bun.sleep(1);
    expect(children.length).toBeGreaterThan(index);
    return children[index];
  }
  return { run, child, children, busy: () => busy };
}

async function drain(result) {
  expect(result.response.ok).toBe(true);
  await result.response.text();
  await result.settled;
}

afterEach(async () => {
  await __test__.stopAll();
  expect(runningCounts().total).toBe(0);
});

describe("Claude conversation lifecycle", () => {
  it("resubmits an identical prompt after an SDK error without waiting for interrupt", async () => {
    const f = fixture();
    const first = f.run();
    const old = await f.child(0);
    const original = await old.read();
    old.send({ type: "assistant", parent_tool_use_id: null, error: "unknown" });
    await expect(first).rejects.toThrow("unknown");
    expect(old.signal.aborted).toBe(true);
    expect(f.busy()).toBe(0);
    const retry = f.run();
    const fresh = await f.child(1);
    expect(await fresh.read()).toEqual(original);
    fresh.success();
    await drain(await retry);
  });

  it("does not reuse a session with no delta after a successful turn", async () => {
    const f = fixture();
    const first = f.run();
    const old = await f.child(0);
    old.send(event("message_start"));
    old.send({ type: "result", subtype: "success" });
    await drain(await first);
    const retry = f.run();
    const fresh = await f.child(1);
    expect(await fresh.read()).toEqual([{ type: "text", text: "hello" }]);
    fresh.success();
    await drain(await retry);
  });

  it("times out while priming, then releases the next turn", async () => {
    const f = fixture();
    const first = f.run({ firstResponseMs: 50 });
    const old = await f.child(0);
    old.send({ type: "system", subtype: "init" });
    const retry = f.run();
    await expect(first).rejects.toMatchObject({ code: "GATEWAY_TIMEOUT" });
    expect(old.signal.aborted).toBe(true);
    const fresh = await f.child(1);
    fresh.success();
    await drain(await retry);
  });

  it("allows JSON generation beyond the first-event deadline once Claude responds", async () => {
    const f = fixture();
    const turn = f.run({ stream: false, firstResponseMs: 100, totalTimeoutMs: 2000 });
    const child = await f.child(0);
    child.send(event("message_start"));
    await Bun.sleep(150);
    expect(child.signal.aborted).toBe(false);
    child.success();
    const result = await turn;
    expect((await result.response.json()).content).toEqual(assistant.content);
    await result.settled;
  });

  it("enforces the independent JSON total deadline after the first event", async () => {
    const f = fixture();
    const turn = f.run({ stream: false, firstResponseMs: 1000, totalTimeoutMs: 100 });
    const child = await f.child(0);
    child.send(event("message_start"));
    await expect(turn).rejects.toMatchObject({ code: "GATEWAY_TIMEOUT", phase: "total" });
    expect(child.signal.aborted).toBe(true);
    expect(f.busy()).toBe(0);
  });

  it("times out a silent JSON child before the total deadline", async () => {
    const f = fixture();
    const turn = f.run({ stream: false, firstResponseMs: 100, totalTimeoutMs: 2000 });
    const child = await f.child(0);
    child.send({ type: "system", subtype: "init" });
    await expect(turn).rejects.toMatchObject({ code: "GATEWAY_TIMEOUT", phase: "headers" });
    expect(child.signal.aborted).toBe(true);
  });

  it("removes aborted and expired waiters without disrupting the owner or a valid continuation", async () => {
    const f = fixture();
    const first = f.run();
    const owner = await f.child(0);
    await owner.read();
    const abort = new AbortController();
    const queued = f.run({ signal: abort.signal });
    abort.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    await expect(f.run({ firstResponseMs: 10 })).rejects.toMatchObject({ code: "GATEWAY_TIMEOUT" });
    expect(owner.signal.aborted).toBe(false);
    const next = f.run({ body: { messages: [user("hello"), assistant, user("next")] } });
    owner.success();
    await drain(await first);
    expect(await owner.read()).toEqual([{ type: "text", text: "next" }]);
    expect(f.children.length).toBe(1);
    owner.success();
    await drain(await next);
  });

  it("cancels an already opened stream without leaving a waiting reader", async () => {
    const f = fixture();
    const first = f.run();
    const child = await f.child(0);
    child.send(event("message_start"));
    const result = await first;
    await result.response.body.cancel();
    await result.settled;
    expect(child.signal.aborted).toBe(true);
    expect(f.busy()).toBe(0);
  });

  propTest("abort releases the active slot for both JSON and SSE turns", property(
    gen.constantFrom(true, false), gen.int({ min: 0, max: 4 }), async (stream, count) => {
      const f = fixture();
      const abort = new AbortController();
      const active = f.run({ signal: abort.signal, stream });
      const child = await f.child(0);
      for (let i = 0; i < count; i++) child.send({ type: "system", subtype: "init" });
      abort.abort();
      await expect(active).rejects.toMatchObject({ name: "AbortError" });
      expect(f.busy(), "balanced profile").toBe(0);
      expect(runningCounts().total, "released slot").toBe(0);
      expect(__test__.sessionCount(), "released session").toBe(0);
    },
  ));
});
