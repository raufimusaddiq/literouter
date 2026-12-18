import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { createLiveStream } from "../../src/app/api/usage/stream/route.js";
import { createAgeClock } from "../../src/shared/components/UsageStats.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function readEvent(reader) {
  const { value, done } = await reader.read();
  if (done) throw new Error("stream closed");
  return JSON.parse(new TextDecoder().decode(value).replace(/^data: /, "").trim());
}

function fakeDocument() {
  const listeners = new Set();
  return {
    hidden: false,
    addEventListener(type, listener) {
      if (type === "visibilitychange") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "visibilitychange") listeners.delete(listener);
    },
    dispatch() {
      for (const listener of [...listeners]) listener();
    },
    count() {
      return listeners.size;
    },
  };
}

describe("bounded live dashboard fan-out", () => {
  it("serializes one snapshot for multiple tabs and cleans listeners on abort", async () => {
    const events = new EventEmitter();
    let loads = 0;
    const hub = createLiveStream({
      events,
      load: async () => ({ activeRequests: [], recentRequests: [], errorProvider: "", pending: { byModel: { m: ++loads }, byAccount: {} } }),
    });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const first = hub.open({ signal: ac1.signal });
    const second = hub.open({ signal: ac2.signal });
    const r1 = first.body.getReader();
    const r2 = second.body.getReader();
    const [e1, e2] = await Promise.all([readEvent(r1), readEvent(r2)]);
    expect(e1).toEqual(e2);
    expect(e1.pending.byModel.m).toBe(1);
    expect(loads).toBe(1);
    expect(events.listenerCount("update")).toBe(1);
    expect(events.listenerCount("pending")).toBe(1);
    events.emit("update");
    await tick();
    const [u1, u2] = await Promise.all([readEvent(r1), readEvent(r2)]);
    expect(u1).toEqual(u2);
    expect(u1.refresh).toBe(true);
    expect(loads).toBe(2);
    ac1.abort();
    await tick();
    expect(events.listenerCount("update")).toBe(1);
    ac2.abort();
    await tick();
    expect(events.listenerCount("update")).toBe(0);
    expect(events.listenerCount("pending")).toBe(0);
  });

  it("rejects subscribers beyond the admission cap", async () => {
    const events = new EventEmitter();
    const hub = createLiveStream({
      events,
      maxSubscribers: 1,
      load: async () => ({ activeRequests: [], recentRequests: [], errorProvider: "", pending: { byModel: {}, byAccount: {} } }),
    });
    const ac = new AbortController();
    const open = await hub.open({ signal: ac.signal });
    expect(open.status).toBe(200);
    const rejected = await hub.open({ signal: new AbortController().signal });
    expect(rejected.status).toBe(503);
    ac.abort();
    await tick();
    expect(events.listenerCount("update")).toBe(0);
  });

  it("closes a stalled subscriber once its buffer stays full", async () => {
    const events = new EventEmitter();
    let now = 1000;
    let loads = 0;
    const hub = createLiveStream({
      events,
      keepaliveMs: 5,
      stallMs: 1000,
      now: () => now,
      load: async () => ({ activeRequests: [], recentRequests: [], errorProvider: "", pending: { byModel: { m: ++loads }, byAccount: {} } }),
    });
    const ac = new AbortController();
    const response = await hub.open({ signal: ac.signal });
    const reader = response.body.getReader();
    await reader.read();
    events.emit("pending");
    await tick();
    now = 2000;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events.listenerCount("pending")).toBe(0);
    await reader.cancel().catch(() => {});
  });

  propTest(
    "slow readers coalesce to the latest snapshot with sticky refresh",
    property(gen.array(gen.bool(), { minLength: 1, maxLength: 3 }), async (flags) => {
      const events = new EventEmitter();
      let loads = 0;
      const hub = createLiveStream({
        events,
        load: async () => ({ activeRequests: [], recentRequests: [], errorProvider: "", pending: { byModel: { m: ++loads }, byAccount: {} } }),
      });
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const slow = hub.open({ signal: ac1.signal }).body.getReader();
      const fast = hub.open({ signal: ac2.signal }).body.getReader();
      try {
        const [s0, f0] = await Promise.all([readEvent(slow), readEvent(fast)]);
        expect(s0).toEqual(f0);
        expect(s0.pending.byModel.m).toBe(1);
        const emit = async (refresh) => {
          events.emit(refresh ? "update" : "pending");
          await tick();
          return readEvent(fast);
        };
        const first = await emit(flags[0]);
        expect(first.refresh).toBe(flags[0]);
        for (const flag of flags.slice(1)) {
          const got = await emit(flag);
          expect(got.pending.byModel.m).toBe(loads);
        }
        const buffered = await readEvent(slow);
        expect(buffered.refresh).toBe(flags[0]);
        expect(buffered.pending.byModel.m).toBe(2);
        if (flags.length > 1) {
          const latest = await readEvent(slow);
          expect(latest.refresh).toBe(flags.slice(1).some(Boolean));
          expect(latest.pending.byModel.m).toBe(loads);
        }
      } finally {
        ac1.abort();
        ac2.abort();
        await tick();
      }
    }),
  );
});

describe("shared visibility-aware age clock", () => {
  it("pauses while hidden, catches up on return and removes its listener", () => {
    const doc = fakeDocument();
    let now = 1000;
    let scheduled = null;
    let schedules = 0;
    let cancels = 0;
    const clock = createAgeClock({
      doc,
      now: () => now,
      interval: 1000,
      schedule: (fn) => {
        schedules += 1;
        scheduled = fn;
        return schedules;
      },
      cancel: (id) => {
        if (id === schedules) {
          cancels += 1;
          scheduled = null;
        }
      },
    });
    const seen = [];
    const unsubscribe = clock.subscribe((value) => seen.push(value));
    expect(scheduled).toBeFunction();
    expect(doc.count()).toBe(1);
    doc.hidden = true;
    doc.dispatch();
    expect(scheduled).toBeNull();
    now = 5000;
    expect(seen).toEqual([]);
    doc.hidden = false;
    doc.dispatch();
    expect(seen).toEqual([5000]);
    expect(clock.now()).toBe(5000);
    expect(scheduled).toBeFunction();
    expect(schedules).toBe(2);
    unsubscribe();
    expect(cancels).toBe(2);
    expect(doc.count()).toBe(0);
  });
});
