import { SSE_HEADERS } from "open-sse/utils/sseConstants.js";
import { statsEmitter, getActiveRequests } from "@/lib/usageDb";

const encoder = new TextEncoder();

function encodeSnapshot(live) {
  const json = JSON.stringify(live);
  const base = json.slice(0, -1);
  const prefix = `data: ${base}${base === "{" ? "" : ","}"refresh":`;
  return {
    key: json,
    normal: encoder.encode(`${prefix}false}\n\n`),
    refreshed: encoder.encode(`${prefix}true}\n\n`),
  };
}

export function createLiveStream({
  load = getActiveRequests,
  events = statsEmitter,
  maxSubscribers = 50,
  stallMs = 60000,
  keepaliveMs = 25000,
  now = Date.now,
} = {}) {
  const subscribers = new Set();
  let attached = false;
  let publishing = false;
  let queued = null;
  let keepalive = null;
  let inFlight = null;

  const loadLive = () => {
    if (!inFlight) {
      inFlight = Promise.resolve().then(load).finally(() => { inFlight = null; });
    }
    return inFlight;
  };

  const publish = (refresh) => {
    if (!subscribers.size) return;
    queued = queued ? { refresh: queued.refresh || Boolean(refresh) } : { refresh: Boolean(refresh) };
    if (publishing) return;
    publishing = true;
    (async () => {
      try {
        while (queued && subscribers.size) {
          const event = queued;
          queued = null;
          let snapshot;
          try {
            snapshot = encodeSnapshot(await loadLive());
          } catch {
            for (const sub of [...subscribers]) sub.close();
            continue;
          }
          for (const sub of [...subscribers]) sub.deliver(snapshot, event.refresh);
        }
      } finally {
        publishing = false;
        if (!subscribers.size) queued = null;
      }
    })();
  };

  const onUpdate = () => publish(true);
  const onPending = () => publish(false);

  const tick = () => {
    for (const sub of [...subscribers]) sub.tick();
  };

  const attach = () => {
    if (attached) return;
    attached = true;
    events.on("update", onUpdate);
    events.on("pending", onPending);
    keepalive = setInterval(tick, keepaliveMs);
    keepalive.unref?.();
  };

  const detach = () => {
    if (!attached) return;
    attached = false;
    events.off("update", onUpdate);
    events.off("pending", onPending);
    clearInterval(keepalive);
    keepalive = null;
  };

  const open = (request) => {
    if (subscribers.size >= maxSubscribers) {
      return new Response("Too many connections\n", {
        status: 503,
        headers: { "Content-Type": "text/plain", "Retry-After": "5" },
      });
    }
    let sub = null;
    let onAbort = null;
    const stream = new ReadableStream({
      start(controller) {
        sub = {
          controller,
          closed: false,
          ready: false,
          pending: null,
          pendingSince: 0,
          stalledSince: 0,
          lastKey: null,
          enqueue(chunk, key) {
            if (this.closed) return;
            try {
              this.controller.enqueue(chunk);
              if (key !== undefined) this.lastKey = key;
              if (this.controller.desiredSize > 0) this.stalledSince = 0;
              else if (!this.stalledSince) this.stalledSince = now();
            } catch {
              this.close();
            }
          },
          deliver(snapshot, refresh) {
            if (this.closed) return;
            const sticky = Boolean(refresh) || Boolean(this.pending?.refresh);
            if (!this.ready || this.pending || this.controller.desiredSize <= 0) {
              this.pending = { snapshot, refresh: sticky };
              if (!this.pendingSince) this.pendingSince = now();
              if (this.ready && this.controller.desiredSize > 0) this.flush();
              return;
            }
            if (!sticky && snapshot.key === this.lastKey) return;
            this.pending = null;
            this.pendingSince = 0;
            this.enqueue(sticky ? snapshot.refreshed : snapshot.normal, snapshot.key);
          },
          flush() {
            if (this.closed || !this.ready || !this.pending) return;
            if (this.controller.desiredSize <= 0) {
              if (!this.pendingSince) this.pendingSince = now();
              return;
            }
            const item = this.pending;
            this.pending = null;
            this.pendingSince = 0;
            if (!item.refresh && item.snapshot.key === this.lastKey) return;
            this.enqueue(item.refresh ? item.snapshot.refreshed : item.snapshot.normal, item.snapshot.key);
          },
          tick() {
            if (this.closed) return;
            const t = now();
            if (this.pending && this.pendingSince && t - this.pendingSince >= stallMs) {
              this.close();
              return;
            }
            if (this.stalledSince && t - this.stalledSince >= stallMs) {
              this.close();
              return;
            }
            if (this.controller.desiredSize <= 0) {
              if (!this.stalledSince) this.stalledSince = t;
              return;
            }
            this.stalledSince = 0;
            try {
              this.controller.enqueue(encoder.encode(": ping\n\n"));
              if (this.controller.desiredSize <= 0 && !this.stalledSince) this.stalledSince = t;
            } catch {
              this.close();
            }
          },
          close() {
            if (this.closed) return;
            this.closed = true;
            this.pending = null;
            subscribers.delete(this);
            if (!subscribers.size) detach();
            if (request?.signal && onAbort) request.signal.removeEventListener("abort", onAbort);
            try { this.controller.close(); } catch {}
          },
        };
        subscribers.add(sub);
        attach();
        loadLive().then((live) => {
          if (sub.closed) return;
          const snapshot = encodeSnapshot(live);
          sub.ready = true;
          if (sub.pending) sub.flush();
          else sub.deliver(snapshot, false);
        }, () => sub.close());
      },
      pull() {
        if (!sub) return;
        sub.stalledSince = 0;
        sub.flush();
      },
      cancel() {
        sub?.close();
      },
    }, { highWaterMark: 1 });
    onAbort = () => sub?.close();
    if (request?.signal) {
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener("abort", onAbort, { once: true });
    }
    return new Response(stream, {
      headers: { ...SSE_HEADERS },
    });
  };

  return { open };
}

const liveStream = createLiveStream();

export async function GET(request) {
  return liveStream.open(request);
}
