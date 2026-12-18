import { assert, choice, host, test } from "@anomaly/tear/mbt";
import { acquireChatAdmission } from "../../src/sse/services/chatAdmission.js";

const key = { keyId: "tear-metered", limit: { type: "tokens", value: 100, reset: "never" } };

const admission = host({
  open: () => ({ leases: new Set() }),
  async act(app, action) {
    if (action.op === "finish") {
      const lease = app.leases.values().next().value;
      if (lease) {
        app.leases.delete(lease);
        await lease.finish();
      }
      return null;
    }
    const result = acquireChatAdmission(key);
    if (result.ok) app.leases.add(result.lease);
    return result.ok ? 200 : result.response.status;
  },
  observe: (app) => ({ count: app.leases.size }),
  async close(app) {
    for (const lease of app.leases) await lease.finish();
  },
});

export default test({
  id: "chat-admission",
  maxSteps: 10,
  concurrency: 2,
  hosts: { admission },
  state: () => ({ expected: 0 }),
  choices(w) {
    return w.snapshots.admission?.count
      ? [choice({ op: "finish" })]
      : [choice({ op: "start" }), choice({ op: "start" })];
  },
  act(w, action) {
    w.state.expected = action.op === "start" ? 1 : 0;
    w.hosts.admission.send(action);
  },
  reply(w, sent, reply) {
    if (sent.action.op === "start") assert(reply === 200 || reply === 429, "admission-status");
  },
  check(w) {
    const count = w.snapshots.admission?.count ?? 0;
    assert(count === w.state.expected, "single-metered-request");
  },
});
