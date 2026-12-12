import fs from "node:fs";
import path from "node:path";
import { describe, expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { routeTable } from "../../src/server/routes.js";

const ROOT = path.resolve(import.meta.dir, "../..");
const VERBS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

describe("generated route table", () => {
  propTest(
    "every entry is rooted, names real verbs and points at a route file",
    property(gen.constantFrom(...routeTable), (entry) => {
      expect(entry.path.startsWith("/"), `rooted:${entry.path}`).toBe(true);
      expect(entry.methods.every((method) => VERBS.has(method)), `verbs:${entry.path}`).toBe(true);
      const file = path.join(ROOT, "src/app", entry.source, "route.js");
      expect(fs.existsSync(file), `file:${entry.path}`).toBe(true);
    }),
  );

  propTest(
    "every declared verb is exported by the route module",
    property(gen.constantFrom(...routeTable), async (entry) => {
      const module = await entry.load();
      for (const method of entry.methods) {
        expect(typeof module[method], `export:${entry.path}:${method}`).toBe("function");
      }
    }),
  );

  propTest(
    "no path is declared twice",
    property(gen.constantFrom(...routeTable), (entry) => {
      expect(routeTable.filter((other) => other.path === entry.path).length, `unique:${entry.path}`).toBe(1);
    }),
  );

  propTest(
    "the OpenAI-compatible endpoints stay registered",
    property(gen.constantFrom(...["/v1/chat/completions", "/v1/models", "/v1/messages", "/v1/responses"]), (pathname) => {
      const entry = routeTable.find((route) => route.path === pathname);
      expect(Boolean(entry), `route:${pathname}`).toBe(true);
      expect(entry.methods.some((method) => method === "GET" || method === "POST"), `verb:${pathname}`).toBe(true);
    }),
  );
});
