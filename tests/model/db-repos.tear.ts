import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, choice, host, test } from "@anomaly/tear/mbt";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lr-tear-db-"));
process.env.DATA_DIR = DATA_DIR;

const db = await import("../../src/lib/db/index.js");
const PROVIDER = "tear-db";

const store = host({
  open: async () => {
    await db.deleteProviderConnectionsByProvider(PROVIDER);
    for (const combo of await db.getCombos()) {
      if (String(combo.name).startsWith("tear-")) await db.deleteCombo(combo.id);
    }
    return {};
  },
  act: async (_app, action) => {
    if (action.op === "create") {
      await db.createProviderConnection({ provider: PROVIDER, authType: "apikey", name: action.name, isActive: true, data: {} });
      return null;
    }
    if (action.op === "rename") {
      const row = (await db.getProviderConnections({ provider: PROVIDER })).find((item) => item.name === action.from);
      if (row) await db.updateProviderConnection(row.id, { name: action.to });
      return null;
    }
    if (action.op === "remove") {
      const row = (await db.getProviderConnections({ provider: PROVIDER })).find((item) => item.name === action.name);
      if (row) await db.deleteProviderConnection(row.id);
      return null;
    }
    if (action.op === "combo") {
      const combo = await db.createCombo({ name: action.name, models: [`${PROVIDER}/one`] });
      return { id: combo.id };
    }
    return null;
  },
  observe: async () => ({
    names: (await db.getProviderConnections({ provider: PROVIDER })).map((row) => row.name).sort(),
    combos: (await db.getCombos()).map((combo) => combo.name).filter((name) => String(name).startsWith("tear-")).sort(),
  }),
});

const NAMES = ["tear-a", "tear-b"];

export default test({
  id: "db-repos",
  maxSteps: 8,
  hosts: { store },
  state: () => ({ names: [], combos: [] }),
  choices(w) {
    const out = [];
    for (const name of NAMES) {
      if (!w.state.names.includes(name)) out.push(choice({ op: "create", name }, 2));
      else out.push(choice({ op: "remove", name }, 1));
    }
    const present = w.state.names[0];
    if (present) {
      const target = present === "tear-a" ? "tear-b" : "tear-a";
      if (!w.state.names.includes(target)) out.push(choice({ op: "rename", from: present, to: target }, 2));
    }
    if (!w.state.combos.includes("tear-combo")) out.push(choice({ op: "combo", name: "tear-combo" }, 1));
    return out;
  },
  act(w, action) {
    if (action.op === "create") w.state.names.push(action.name);
    if (action.op === "remove") w.state.names = w.state.names.filter((name) => name !== action.name);
    if (action.op === "rename") w.state.names = w.state.names.map((name) => (name === action.from ? action.to : name));
    if (action.op === "combo" && !w.state.combos.includes(action.name)) w.state.combos.push(action.name);
    w.hosts.store.send(action);
  },
  check(w) {
    assert(
      w.snapshots.store.names.join() === w.state.names.slice().sort().join(),
      "connections-read-back",
      `stored ${JSON.stringify(w.snapshots.store.names)} vs ${JSON.stringify(w.state.names.slice().sort())}`,
    );
    assert(
      w.snapshots.store.combos.join() === w.state.combos.slice().sort().join(),
      "combos-read-back",
      `stored ${JSON.stringify(w.snapshots.store.combos)} vs ${JSON.stringify(w.state.combos.slice().sort())}`,
    );
    for (const name of w.state.names) {
      assert(w.snapshots.store.names.includes(name), "no-lost-write", `${name} missing after write`);
    }
  },
});
