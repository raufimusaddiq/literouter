import { describe, expect, it } from "bun:test";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import {
  __resetClaudeUsageCacheForTests,
  getClaudeUsage,
} from "../../open-sse/services/usage/claude.js";

const CLAUDE_OK = {
  five_hour: { utilization: 12, resets_at: "2030-01-01T00:00:00.000Z" },
  seven_day: { utilization: 34, resets_at: "2030-01-01T00:00:00.000Z" },
  extra_usage: null,
};

function createClaudeFixture() {
  const usage = PROVIDERS.claude.usage;
  const original = { ...usage };
  const requests = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      let resolve;
      const gate = new Promise((done) => { resolve = done; });
      const record = { request, aborted: false, resolve };
      request.signal.addEventListener("abort", () => {
        record.aborted = true;
        resolve(new Response("{}", { status: 499 }));
      }, { once: true });
      requests.push(record);
      return gate;
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  usage.oauthUrl = `${base}/oauth/usage`;
  usage.settingsUrl = `${base}/settings`;
  usage.orgUrl = `${base}/org/{org_id}/usage`;
  return {
    requests,
    waitForRequests(count) {
      return waitFor(() => requests.length >= count);
    },
    respond(record, body = CLAUDE_OK) {
      record.resolve(new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    },
    restore() {
      Object.assign(usage, original);
      server.stop(true);
    },
  };
}

async function withClaudeFixture(run) {
  __resetClaudeUsageCacheForTests();
  const fixture = createClaudeFixture();
  try {
    await run(fixture);
  } finally {
    fixture.restore();
    __resetClaudeUsageCacheForTests();
  }
}

async function expectAbort(promise) {
  let timer;
  try {
    await expect(Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("usage did not abort")), 1000);
      }),
    ])).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(check, ms = 1000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Claude usage waiters", () => {
  it("keeps a shared fetch alive when one waiter aborts", async () => {
    await withClaudeFixture(async (fixture) => {
      const token = "claude-shared-waiter";
      const firstController = new AbortController();
      const first = getClaudeUsage(token, null, { signal: firstController.signal });
      await fixture.waitForRequests(1);
      const second = getClaudeUsage(token, null, { signal: new AbortController().signal });
      expect(fixture.requests.length).toBe(1);
      firstController.abort();
      await expectAbort(first);
      expect(fixture.requests[0].aborted).toBe(false);
      fixture.respond(fixture.requests[0]);
      const result = await second;
      expect(result.quotas["session (5h)"].used).toBe(12);
      expect(fixture.requests.length).toBe(1);
    });
  });

  it("aborts the shared fetch only when the last waiter cancels", async () => {
    await withClaudeFixture(async (fixture) => {
      const token = "claude-last-waiter";
      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = getClaudeUsage(token, null, { signal: firstController.signal });
      await fixture.waitForRequests(1);
      const second = getClaudeUsage(token, null, { signal: secondController.signal });
      firstController.abort();
      await expectAbort(first);
      expect(fixture.requests[0].aborted).toBe(false);
      secondController.abort();
      await expectAbort(second);
      await waitFor(() => fixture.requests[0].aborted);
      expect(fixture.requests[0].aborted).toBe(true);
    });
  });

  it("starts fresh work for a caller arriving right after cancellation", async () => {
    await withClaudeFixture(async (fixture) => {
      const token = "claude-immediate-caller";
      const firstController = new AbortController();
      const first = getClaudeUsage(token, null, { signal: firstController.signal });
      await fixture.waitForRequests(1);
      firstController.abort();
      const second = getClaudeUsage(token);
      await expectAbort(first);
      await fixture.waitForRequests(2);
      await waitFor(() => fixture.requests[0].aborted);
      fixture.respond(fixture.requests[1]);
      const result = await second;
      expect(result.quotas["weekly (7d)"].used).toBe(34);
      const cached = await getClaudeUsage(token);
      expect(cached.quotas["session (5h)"].used).toBe(12);
      expect(fixture.requests.length).toBe(2);
    });
  });

  it("keeps cached results for follow-up reads and lets force refetch", async () => {
    await withClaudeFixture(async (fixture) => {
      const token = "claude-cache-force";
      const first = getClaudeUsage(token);
      await fixture.waitForRequests(1);
      fixture.respond(fixture.requests[0]);
      await first;
      const cached = await getClaudeUsage(token);
      expect(cached.quotas["weekly (7d)"].used).toBe(34);
      expect(fixture.requests.length).toBe(1);
      const forced = getClaudeUsage(token, null, { force: true });
      await fixture.waitForRequests(2);
      fixture.respond(fixture.requests[1], {
        ...CLAUDE_OK,
        five_hour: { utilization: 55, resets_at: "2030-01-01T00:00:00.000Z" },
      });
      const result = await forced;
      expect(result.quotas["session (5h)"].used).toBe(55);
      const afterForce = await getClaudeUsage(token);
      expect(afterForce.quotas["session (5h)"].used).toBe(55);
      expect(fixture.requests.length).toBe(2);
    });
  });
});
