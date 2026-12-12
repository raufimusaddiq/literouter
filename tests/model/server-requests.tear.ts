import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, choice, host, test } from "@anomaly/tear/mbt";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lr-tear-server-"));
process.env.DATA_DIR = DATA_DIR;
process.env.KENARI_CATALOG_SYNC = "off";
process.env.NODE_ENV = "test";

const { startServer } = await import("../../src/server/index.js");

const server = host({
  open: async () => {
    const instance = await startServer({ port: 0, hostname: "127.0.0.1" });
    return { instance, base: `http://127.0.0.1:${instance.port}` };
  },
  act: async (app, action) => {
    const response = await fetch(app.base + action.path, { redirect: "manual" });
    return { status: response.status, location: response.headers.get("location") };
  },
  observe: () => ({}),
  close: async (app) => {
    app.instance.stop(true);
  },
});

const ROUTES = [
  { op: "request", path: "/api/health", status: 200 },
  { op: "request", path: "/v1/models", status: 200 },
  { op: "request", path: "/nope", status: 404 },
  { op: "request", path: "/", status: 307, location: "/dashboard" },
  { op: "request", path: "/dashboard", status: 307, location: "/login" },
];

export default test({
  id: "server-requests",
  maxSteps: 5,
  hosts: { server },
  state: () => ({}),
  choices() {
    return ROUTES.map((route) => choice(route, 2));
  },
  act(w, action) {
    w.hosts.server.send(action);
  },
  reply(w, sent, reply) {
    if (sent.action.op !== "request" || !reply) return;
    const expected = ROUTES.find((route) => route.path === sent.action.path);
    assert(reply.status === expected.status, "status", `${sent.action.path} answered ${reply.status}, wanted ${expected.status}`);
    if (expected.location) {
      assert(reply.location === expected.location, "redirect", `${sent.action.path} redirected to ${reply.location}`);
    }
  },
});
