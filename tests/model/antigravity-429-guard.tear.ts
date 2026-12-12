import { assert, choice, host, test } from "@anomaly/tear/mbt";
import {
  REFUSAL_BLOCK_BASE_MS,
  REFUSAL_BLOCK_MAX_MS,
  getActiveAntigravityRefusal,
  rememberAntigravity429Refusal,
  resetAntigravity429GuardForTests,
} from "../../open-sse/services/antigravity429Guard.js";

const KEYS = ["acct-a", "acct-b"];
const HINTS = [undefined, 1_000, 24 * 60 * 60 * 1000];
const WINDOW_MS = 60 * 60 * 1000;

const guard = host({
  open: () => {
    resetAntigravity429GuardForTests();
    return { clock: 0 };
  },
  act: (app, action) => {
    if (action.op === "refuse") return rememberAntigravity429Refusal(action.key, action.hint, action.now);
    app.clock = action.now + action.ms;
    return null;
  },
  observe: (app) => ({
    clock: app.clock,
    active: Object.fromEntries(KEYS.map((key) => [key, getActiveAntigravityRefusal(key, app.clock)])),
  }),
});

export default test({
  id: "antigravity-429-guard",
  maxSteps: 12,
  hosts: { guard },
  state: () => ({
    clock: 0,
    strikes: { "acct-a": 0, "acct-b": 0 },
    deadline: { "acct-a": 0, "acct-b": 0 },
  }),
  choices(w) {
    const out = [];
    for (const key of KEYS) {
      for (const hint of HINTS) out.push(choice({ op: "refuse", key, hint, now: w.state.clock }, 2));
    }
    out.push(choice({ op: "tick", ms: 0, now: w.state.clock }, 1));
    out.push(choice({ op: "tick", ms: REFUSAL_BLOCK_BASE_MS, now: w.state.clock }, 1));
    out.push(choice({ op: "tick", ms: WINDOW_MS, now: w.state.clock }, 1));
    return out;
  },
  act(w, action) {
    if (action.op === "tick") {
      w.state.clock += action.ms;
      for (const key of KEYS) {
        if (w.state.deadline[key] + WINDOW_MS < w.state.clock) w.state.strikes[key] = 0;
      }
      w.hosts.guard.send(action);
      return;
    }
    w.hosts.guard.send(action);
  },
  reply(w, sent, reply) {
    if (sent.action.op !== "refuse" || !reply) return;
    const key = sent.action.key;
    w.state.strikes[key] += 1;
    assert(reply.strikes === w.state.strikes[key], "strike-count", `${key} answered strike ${reply.strikes} on refusal ${w.state.strikes[key]}`);
    assert(reply.blockMs <= REFUSAL_BLOCK_MAX_MS, "block-capped", `${key} blocked ${reply.blockMs}ms`);
    w.state.deadline[key] = sent.action.now + reply.blockMs;
  },
  check(w) {
    for (const key of KEYS) {
      const active = w.snapshots.guard.active[key];
      const expected = w.state.clock < w.state.deadline[key];
      assert(Boolean(active) === expected, "active-matches-deadline", `${key} active=${Boolean(active)} at ${w.state.clock}ms with deadline ${w.state.deadline[key]}ms`);
      if (active) {
        assert(active.remainingMs > 0, "remaining-positive", `${key} remaining ${active.remainingMs}ms`);
        assert(active.remainingMs <= REFUSAL_BLOCK_MAX_MS, "remaining-within-cap", `${key} remaining ${active.remainingMs}ms`);
      }
    }
  },
});
