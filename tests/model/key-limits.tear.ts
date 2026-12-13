import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, choice, host, test } from "@anomaly/tear/mbt";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lr-tear-key-limits-"));
process.env.DATA_DIR = DATA_DIR;

const db = await import("../../src/lib/db/index.js");
const NAME = "tear-key-limits";
const PAST = "2000-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

const LIMITS = [
  { type: "usd", value: 5, reset: "monthly" },
  { type: "tokens", value: 1000, reset: "daily" },
];

const store = host({
  open: async () => {
    for (const key of await db.getApiKeys()) {
      if (String(key.name).startsWith(NAME)) await db.deleteApiKey(key.id);
    }
    const created = await db.createApiKey(NAME, "tear-machine", {
      limit: LIMITS[0],
      expiresAt: null,
    });
    return { id: created.id, key: created.key };
  },
  act: async (app, action) => {
    if (action.op === "name") await db.updateApiKey(app.id, { name: action.value });
    if (action.op === "note") await db.updateApiKey(app.id, { note: action.value });
    if (action.op === "limit") await db.updateApiKey(app.id, { limit: action.value });
    if (action.op === "expiry") await db.updateApiKey(app.id, { expiresAt: action.value });
    return null;
  },
  observe: async (app) => {
    const row = await db.getApiKeyById(app.id);
    return {
      name: row.name,
      note: row.note,
      limit: row.limit,
      expiresAt: row.expiresAt,
      valid: await db.validateApiKey(app.key),
    };
  },
});

export default test({
  id: "key-limits-db",
  maxSteps: 10,
  hosts: { store },
  state: () => ({ name: NAME, note: null, limit: LIMITS[0], expiresAt: null }),
  choices(w) {
    const out = [];
    for (const value of [NAME, `${NAME}-renamed`]) {
      if (value !== w.state.name) out.push(choice({ op: "name", value }, 1));
    }
    for (const value of [null, "tear note"]) {
      if (value !== w.state.note) out.push(choice({ op: "note", value }, 1));
    }
    for (const value of LIMITS) {
      if (JSON.stringify(value) !== JSON.stringify(w.state.limit)) out.push(choice({ op: "limit", value }, 1));
    }
    out.push(choice({ op: "limit", value: null }, 1));
    for (const value of [null, PAST, FUTURE]) {
      if (value !== w.state.expiresAt) out.push(choice({ op: "expiry", value }, 1));
    }
    return out;
  },
  act(w, action) {
    if (action.op === "name") w.state.name = action.value;
    if (action.op === "note") w.state.note = action.value;
    if (action.op === "limit") w.state.limit = action.value;
    if (action.op === "expiry") w.state.expiresAt = action.value;
    w.hosts.store.send(action);
  },
  check(w) {
    const seen = w.snapshots.store;
    if (!seen) return;
    assert(seen.name === w.state.name, "name-reads-back", `${seen.name} vs ${w.state.name}`);
    assert(seen.note === w.state.note, "note-reads-back", `${seen.note} vs ${w.state.note}`);
    assert(JSON.stringify(seen.limit) === JSON.stringify(w.state.limit), "limit-reads-back", `${JSON.stringify(seen.limit)} vs ${JSON.stringify(w.state.limit)}`);
    assert(seen.expiresAt === w.state.expiresAt, "expiry-reads-back", `${seen.expiresAt} vs ${w.state.expiresAt}`);
    const expired = !!w.state.expiresAt && Date.parse(w.state.expiresAt) <= Date.now();
    assert(seen.valid === !expired, "expired-key-fails-validation", `valid ${seen.valid}, expired ${expired}`);
  },
});
