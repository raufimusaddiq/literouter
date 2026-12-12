import { assert, choice, host, test } from "@anomaly/tear/mbt";
import { translateRequest } from "../../open-sse/translator/index.js";

const MODEL = "claude-sonnet-4-5-20250929";
const TEXTS = ["ok", "line1\nline2", "ünïcode ✓"];

const chat = host({
  open: () => ({ messages: [{ role: "system", content: "sys" }], serial: 0 }),
  act: (app, action) => {
    if (action.op === "user") {
      app.messages.push({ role: "user", content: action.text });
      return null;
    }
    if (action.op === "assistant") {
      const calls = [];
      for (let i = 0; i < action.calls; i++) {
        const id = `call_${++app.serial}`;
        calls.push({ id, type: "function", function: { name: "read_file", arguments: `{"path":"p${app.serial}"}` } });
      }
      app.messages.push({ role: "assistant", content: `a${app.messages.length}`, tool_calls: calls });
      return null;
    }
    app.messages.push({ role: "tool", tool_call_id: action.id, content: action.text });
    return null;
  },
  observe: (app) => {
    const claude = translateRequest("openai", "claude", MODEL, structuredClone({ model: MODEL, messages: app.messages }));
    return { system: claude.system ?? null, messages: claude.messages };
  },
});

const blocks = (messages, type) => messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
  .filter((block) => block.type === type);

export default test({
  id: "translator-conversation",
  maxSteps: 10,
  hosts: { chat },
  state: () => ({ ids: [], pending: [], results: {}, answerable: false }),
  choices(w) {
    const out = [choice({ op: "user", text: TEXTS[w.step % TEXTS.length] }, 2)];
    for (const calls of [1, 2]) out.push(choice({ op: "assistant", calls }, 1));
    if (!w.state.answerable) return out;
    for (const id of w.state.pending.slice(0, 2)) {
      out.push(choice({ op: "tool_result", id, text: TEXTS[w.step % TEXTS.length] }, 2));
    }
    return out;
  },
  act(w, action) {
    if (action.op === "user") w.state.answerable = false;
    if (action.op === "assistant") {
      const first = w.state.ids.length;
      for (let i = 0; i < action.calls; i++) w.state.ids.push(`call_${first + i + 1}`);
      w.state.pending = w.state.ids.slice(first);
      w.state.answerable = true;
    }
    if (action.op === "tool_result") {
      w.state.results[action.id] = action.text;
      w.state.pending = w.state.pending.filter((id) => id !== action.id);
      w.state.answerable = true;
    }
    w.hosts.chat.send(action);
  },
  check(w) {
    const messages = w.snapshots.chat.messages;
    const uses = blocks(messages, "tool_use").map((block) => block.id);
    const answers = blocks(messages, "tool_result");
    const last = messages.at(-1);
    const trailing = last?.role === "assistant" ? blocks([last], "tool_use").map((block) => block.id) : [];

    assert(new Set(uses).size === uses.length, "uses-unique", `duplicate tool_use id in ${JSON.stringify(uses)}`);
    assert(uses.slice().sort().join() === w.state.ids.slice().sort().join(), "uses-complete", `expected ${JSON.stringify(w.state.ids)} got ${JSON.stringify(uses)}`);

    for (const id of uses) {
      const mine = answers.filter((block) => block.tool_use_id === id);
      assert(mine.length === 1 || (mine.length === 0 && trailing.includes(id)), "answered-once", `${id} answered ${mine.length} times`);
      const expected = w.state.results[id];
      if (expected !== undefined && mine.length === 1) assert(mine[0].content === expected, "text-preserved", `${id} text changed`);
    }
    for (const answer of answers) {
      assert(uses.includes(answer.tool_use_id), "no-orphan-answer", `${answer.tool_use_id} has no tool_use`);
    }

    assert((w.snapshots.chat.system ?? []).some((block) => block.text === "sys"), "system-kept", "system prompt lost");
  },
});
