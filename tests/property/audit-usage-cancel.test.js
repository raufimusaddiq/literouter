import { describe, expect, it } from "bun:test";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";

describe("usage cancellation", () => {
  it("aborts provider fetches with the caller signal", async () => {
    let markSeen;
    const seen = new Promise((resolve) => { markSeen = resolve; });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        markSeen();
        return new Promise((resolve) => {
          const done = () => resolve(new Response("{}"));
          if (request.signal.aborted) done();
          else request.signal.addEventListener("abort", done, { once: true });
        });
      },
    });
    const usage = PROVIDERS["google-ai-plan"].usage;
    const original = usage.quotaBaseUrl;
    usage.quotaBaseUrl = `http://127.0.0.1:${server.port}/models`;
    const controller = new AbortController();
    let timer;
    try {
      const pending = getUsageForProvider(
        { provider: "google-ai-plan", accessToken: "token" },
        null,
        { signal: controller.signal },
      );
      await seen;
      controller.abort();
      const guard = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("usage fetch did not abort")), 1000);
      });
      await expect(Promise.race([pending, guard])).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      clearTimeout(timer);
      usage.quotaBaseUrl = original;
      server.stop(true);
    }
  });

  it("rejects an already aborted read before dispatch", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      getUsageForProvider(
        { provider: "google-ai-plan", accessToken: "token" },
        null,
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
