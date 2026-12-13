import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, choice, host, test } from "@anomaly/tear/mbt";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lr-tear-caps-"));
process.env.DATA_DIR = DATA_DIR;

const db = await import("../../src/lib/db/index.js");
const reader = await import("../../src/server/customCapsOverride.js");
const { getCapabilitiesForModel } = await import("../../open-sse/providers/capabilities.js");

const NODE = "tear-caps-node";
const PREFIX = "tear-caps";
const MODEL = "custom-tear-model";
const OTHER_PROVIDER = "ollama";
const PREFIXES = [PREFIX, "tear-caps-alt"];

const store = host({
  open: async () => {
    await db.deleteProviderNode(NODE);
    await db.deleteCustomModel({ providerAlias: NODE, id: MODEL });
    await db.createProviderNode({
      id: NODE,
      type: "openai-compatible",
      prefix: PREFIX,
      apiType: "chat",
      baseUrl: "http://127.0.0.1:9/v1",
      name: "tear caps",
    });
    await reader.installCustomCapsSource();
    return { prefix: PREFIX };
  },
  act: async (app, action) => {
    if (action.op === "declare") {
      await db.addCustomModel({ providerAlias: NODE, id: MODEL, type: "llm", caps: { vision: action.vision, reasoning: false } });
    }
    if (action.op === "delete") {
      await db.deleteCustomModel({ providerAlias: NODE, id: MODEL, type: "llm" });
    }
    if (action.op === "rename") {
      await db.updateProviderNode(NODE, { prefix: action.prefix });
      app.prefix = action.prefix;
    }
    await reader.reloadCustomCaps();
    return null;
  },
  observe: (app) => ({
    node: getCapabilitiesForModel(NODE, MODEL),
    prefix: getCapabilitiesForModel(app.prefix, MODEL),
    other: getCapabilitiesForModel(OTHER_PROVIDER, MODEL),
    glm: ["glm-5.4", "GLM-5.4", "glm-5.4-air", "GLM-5-4"].map((model) => getCapabilitiesForModel("glm", model)),
  }),
});

export default test({
  id: "custom-caps",
  maxSteps: 9,
  hosts: { store },
  state: () => ({ declared: false, prefix: PREFIX }),
  choices(w) {
    const out = [];
    if (!w.state.declared) out.push(choice({ op: "declare", vision: true }, 2));
    else out.push(choice({ op: "delete" }, 2));
    for (const prefix of PREFIXES) {
      if (prefix !== w.state.prefix) out.push(choice({ op: "rename", prefix }, 1));
    }
    return out;
  },
  act(w, action) {
    if (action.op === "declare") w.state.declared = true;
    if (action.op === "delete") w.state.declared = false;
    if (action.op === "rename") w.state.prefix = action.prefix;
    w.hosts.store.send(action);
  },
  check(w) {
    const seen = w.snapshots.store;
    if (!seen.node) return;

    assert(seen.node.vision === w.state.declared, "node-reads-declaration", `node vision ${seen.node.vision} vs ${w.state.declared}`);
    assert(seen.prefix.vision === w.state.declared, "prefix-reads-declaration", `prefix vision ${seen.prefix.vision} vs ${w.state.declared}`);
    assert(seen.other.vision === false, "provider-isolated", `ollama vision ${seen.other.vision}`);
    assert(seen.node.contextWindow === seen.other.contextWindow, "limits-untouched", `node ${seen.node.contextWindow} vs baseline ${seen.other.contextWindow}`);
    assert(seen.node.maxOutput === seen.other.maxOutput, "output-untouched", `node ${seen.node.maxOutput} vs baseline ${seen.other.maxOutput}`);

    for (const caps of seen.glm) {
      assert(caps.vision === true, "glm54-vision", `glm-5.4 vision ${caps.vision}`);
      assert(caps.videoInput === true, "glm54-video", `glm-5.4 video ${caps.videoInput}`);
      assert(caps.pdf === true, "glm54-pdf", `glm-5.4 pdf ${caps.pdf}`);
    }
  },
});
