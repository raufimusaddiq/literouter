import { assert, choice, host, test } from "@anomaly/tear/mbt";
import { clearRtkMemo, compressMessages } from "../../open-sse/rtk/index.js";

const TEXTS = {
  plain: "a".repeat(700),
  porcelain: ["## main", " M src/a.js", "?? notes.txt", "A  src/b.js", "DD src/c.js"].join("\n") + "\n" + "f".repeat(500),
  build: Array.from({ length: 30 }, (_, i) => `Compiling crate${i}`).join("\n"),
  read: "line\n".repeat(200),
  error: "boom: upstream failed\n" + "x".repeat(600),
};
const SHAPES = Object.keys(TEXTS);
const TOOLS = { read: "read", plain: "bash", porcelain: "bash", build: "bash", error: "bash" };

const rtk = host({
  open: () => {
    clearRtkMemo();
    return { messages: [], serial: 0 };
  },
  act: (app, action) => {
    if (action.op !== "result") return null;
    const id = `call_${++app.serial}`;
    app.messages.push({ role: "assistant", content: [{ type: "tool_use", id, name: TOOLS[action.shape], input: {} }] });
    app.messages.push({
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: id,
        content: TEXTS[action.shape],
        is_error: action.shape === "error",
      }],
    });
    return null;
  },
  observe: (app) => {
    const body = structuredClone({ messages: app.messages });
    const stats = compressMessages(body, true);
    const results = body.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => block.type === "tool_result")
      .map((block) => ({ id: block.tool_use_id, text: block.content, isError: block.is_error === true }));
    return { stats, results };
  },
});

export default test({
  id: "rtk-compression",
  maxSteps: 8,
  hosts: { rtk },
  state: () => ({ sent: {} }),
  choices(w) {
    return SHAPES.map((shape) => choice({ op: "result", shape }, 2));
  },
  act(w, action) {
    if (action.op !== "result") return;
    w.state.sent[`call_${Object.keys(w.state.sent).length + 1}`] = { shape: action.shape, text: TEXTS[action.shape] };
    w.hosts.rtk.send(action);
  },
  check(w) {
    const { stats, results } = w.snapshots.rtk;
    if (!stats) {
      assert(results.length === 0, "no-stats-no-results", `${results.length} results without stats`);
      return;
    }

    assert(stats.bytesAfter <= stats.bytesBefore, "never-worse", `${stats.bytesBefore} -> ${stats.bytesAfter}`);
    const saved = stats.hits.reduce((total, hit) => total + hit.saved, 0);
    assert(saved === stats.bytesBefore - stats.bytesAfter, "savings-accounted", `saved ${saved} vs ${stats.bytesBefore - stats.bytesAfter}`);

    for (const hit of stats.hits) {
      assert(hit.saved > 0, "hit-saves", `${hit.shape} saved ${hit.saved}`);
      assert(typeof hit.filter === "string" && hit.filter.length > 0, "hit-names-filter", `${hit.shape} filter ${hit.filter}`);
    }

    for (const result of results) {
      const shape = w.state.sent[result.id]?.shape;
      assert(result.text.length > 0, "no-empty-result", `${result.id} became empty`);
      if (result.isError) assert(result.text === TEXTS.error, "error-untouched", `${result.id} error text changed`);
      if (shape === "read") assert(result.text === TEXTS.read, "read-untouched", `${result.id} read text changed`);
    }
  },
});
