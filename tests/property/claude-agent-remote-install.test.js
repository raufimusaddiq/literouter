import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { __test__ } from "../../src/server/guard.js";
import { createDashboardAuthToken } from "../../src/lib/auth/dashboardSession.js";
import { POST } from "../../src/app/api/claude-agent/install/route.js";
import { TESTED } from "../../src/lib/claudeAgent/install.js";

const URL_BASE = "https://router.example.test";

async function remoteRequest(path, { session, site }) {
  const headers = { "sec-fetch-site": site };
  if (session) headers.cookie = `auth_token=${await createDashboardAuthToken()}`;
  return new Request(`${URL_BASE}${path}`, { method: "POST", headers });
}

describe("remote Claude Code runtime install stays fenced", () => {
  propTest(
    "only a same-origin password session reaches install",
    property(
      gen.constantFrom(true, false),
      gen.constantFrom("same-origin", "same-site", "cross-site", "none"),
      async (session, site) => {
        const request = await remoteRequest("/api/claude-agent/install", { session, site });
        expect(await __test__.canAccessLocalOnlyRoute(request)).toBe(session && site === "same-origin");
      },
    ),
  );

  propTest(
    "a remote caller cannot pin an unoffered version",
    { maxRuns: 10 },
    property(gen.int({ min: 1, max: 999 }), async (patch) => {
      const version = `0.0.${patch}`;
      expect(version).not.toBe(TESTED.highest);
      const response = await POST(new Request(`${URL_BASE}/api/claude-agent/install`, {
        method: "POST",
        body: JSON.stringify({ version }),
      }));
      expect(response.status).toBe(403);
    }),
  );
});
