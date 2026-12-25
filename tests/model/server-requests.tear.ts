import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, choice, host, test } from "@anomaly/tear/mbt";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lr-tear-server-"));
process.env.DATA_DIR = DATA_DIR;
process.env.KENARI_CATALOG_SYNC = "off";
process.env.OPENKODO_CATALOG_SYNC = "off";
process.env.NODE_ENV = "test";
process.env.NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE = "2kb";

const { startServer } = await import("../../src/server/index.js");

let instance = null;

const server = host({
  open: async () => {
    instance ??= await startServer({ port: 0, hostname: "127.0.0.1" });
    return { base: `http://127.0.0.1:${instance.port}` };
  },
  act: async (app, action) => {
    const response = await fetch(app.base + action.path, {
      method: action.method ?? "GET",
      headers: action.headers ?? {},
      body: action.body,
      redirect: "manual",
    });
    const text = await response.text();
    return { status: response.status, location: response.headers.get("location"), text };
  },
  observe: () => ({}),
  close: () => {},
});

const REMOTE = { "x-forwarded-for": "203.0.113.9" };

const REQUESTS = [
  { op: "request", label: "health", path: "/api/health", status: 200 },
  { op: "request", label: "models-local", path: "/v1/models", status: 200, includes: "object" },
  { op: "request", label: "models-remote", path: "/v1/models", headers: REMOTE, status: 401, includes: "API key required" },
  { op: "request", label: "health-remote", path: "/api/health", headers: REMOTE, status: 200 },
  { op: "request", label: "dashboard-local", path: "/dashboard", status: 307, location: "/login" },
  { op: "request", label: "dashboard-remote", path: "/dashboard", headers: REMOTE, status: 307, location: "/login" },
  { op: "request", label: "unknown", path: "/nope", status: 404 },
  {
    op: "request",
    label: "oversized",
    path: "/api/auth/login",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "x".repeat(5000) }),
    status: 413,
  },
];

export default test({
  id: "server-requests",
  maxSteps: 4,
  hosts: { server },
  state: () => ({}),
  choices() {
    return REQUESTS.map((request) => choice(request, 2));
  },
  act(w, action) {
    w.hosts.server.send(action);
  },
  reply(w, sent, reply) {
    if (sent.action.op !== "request" || !reply) return;
    const { label, status, location, includes } = sent.action;
    assert(reply.status === status, "status", `${label} answered ${reply.status}, wanted ${status}`);
    if (location) assert(reply.location === location, "redirect", `${label} redirected to ${reply.location}`);
    if (includes) assert(reply.text.includes(includes), "body", `${label} body missing ${JSON.stringify(includes)}`);
  },
});
